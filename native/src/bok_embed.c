/*
 * bok_embed —— 用本地 onnxruntime 跑 bge-small-zh，暴露极简 C ABI 给 JS（koffi FFI）。
 *
 * ## 为什么自己写
 *
 * 断网环境装不上 onnxruntime-node / @huggingface/transformers（都要联网拉预编译二进制），
 * 但系统里（sherpa-onnx 包）有一个完整的 onnxruntime 动态库。
 * 它没有被 strip，符号表能反查到 OrtApi 函数指针表的索引，
 * 故不必依赖官方的 onnxruntime_c_api.h（那个头文件机器上也没有）。
 *
 * 反查方法与结果见 docs/本地推理.md 与 native/probe/ort_dump.c。
 *
 * ## 跨平台
 *
 * 只有动态库加载这一段是平台相关的：
 *   Linux/macOS  dlopen / dlsym      （-ldl）
 *   Windows      LoadLibraryA / GetProcAddress
 * 其余全是标准 C。故用 BOK_DL_* 宏隔开，业务代码不分平台。
 *
 * 编译：
 *   Linux    gcc -O2 -shared -fPIC -o libbok_embed.so src/bok_embed.c -ldl -lm
 *   macOS    cc  -O2 -shared -fPIC -o libbok_embed.dylib src/bok_embed.c -lm
 *   Windows  cl /LD /O2 bok_embed.c /Fe:bok_embed.dll
 *            （或 mingw: x86_64-w64-mingw32-gcc -O2 -shared -o bok_embed.dll src/bok_embed.c）
 *
 * ## ABI 稳定性
 *
 * 只导出 4 个函数，参数全是 C 基本类型与指针，不含结构体——
 * koffi / ctypes 都能直接绑定，不需要额外的头文件生成步骤。
 */
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

/* ===== 平台抽象：动态库加载 ===== */

#ifdef _WIN32
  #include <windows.h>
  typedef HMODULE bok_lib_t;
  #define BOK_LIB_FAILED NULL
  static bok_lib_t bok_dl_open(const char* p) { return LoadLibraryA(p); }
  static void*     bok_dl_sym(bok_lib_t h, const char* s) { return (void*)GetProcAddress(h, s); }
  static const char* bok_dl_err(void) {
    /* GetLastError 只给编号；转成简短说明，避免依赖 FormatMessage 的缓冲管理 */
    static char buf[64];
    snprintf(buf, sizeof buf, "Win32 error %lu", (unsigned long)GetLastError());
    return buf;
  }
  /* Windows 的 .dll 必须显式加扩展名；调用方传的路径可能没有 */
  #define BOK_LIB_SUFFIX ".dll"
#else
  #include <dlfcn.h>
  typedef void* bok_lib_t;
  #define BOK_LIB_FAILED NULL
  static bok_lib_t bok_dl_open(const char* p) { return dlopen(p, RTLD_NOW | RTLD_GLOBAL); }
  static void*     bok_dl_sym(bok_lib_t h, const char* s) { return dlsym(h, s); }
  static const char* bok_dl_err(void) { return dlerror(); }
  #define BOK_LIB_SUFFIX ".so"
#endif

/* 导出宏：Windows 需要显式 __declspec(dllexport) */
#ifdef _WIN32
  #define BOK_API __declspec(dllexport)
#else
  #define BOK_API __attribute__((visibility("default")))
#endif

/* ===== ONNX Runtime 的最小类型声明 ===== */

typedef void OrtEnv, OrtSessionOptions, OrtSession, OrtValue, OrtAllocator;
typedef void OrtStatus, OrtMemoryInfo, OrtRunOptions, OrtTensorTypeAndShapeInfo;

/*
 * OrtApi 函数指针表的索引。
 * 由 native/probe/ort_dump.c 从「符号地址 == 表项值」反查得出，
 * 每一项都验证过，不是照抄头文件。
 */
enum {
  I_CreateEnv                       = 3,
  I_CreateSession                   = 7,
  I_Run                             = 9,
  I_GetErrorMessage                 = 2,
  I_CreateTensor                    = 49,
  I_GetTensorMutableData            = 51,
  I_GetAllocator                    = 78,
  I_SessionGetInputCount            = 30,
  I_SessionGetInputName             = 36,
  I_SessionGetOutputCount           = 31,
  I_SessionGetOutputName            = 37,
  I_GetTensorTypeAndShape           = 65,
  I_GetTensorShapeElementCount      = 64,
  I_GetDimensionsCount              = 61,
  I_GetDimensions                   = 62,
  I_CreateCpuMemoryInfo             = 69,
};

#define A(type, idx) ((type)g_api[idx])

/** ONNX TensorElementDataType: FLOAT=1, INT64=7 */
#define BOK_TENSOR_FLOAT 1
#define BOK_TENSOR_INT64 7

/** bge-small-zh 的输出维度 */
#define BOK_DIM 512

/** 模型支持的最大序列长度 */
#define BOK_MAX_SEQ 512

/* ===== 全局状态 ===== */

static uintptr_t*            g_api      = NULL;
static OrtEnv*               g_env      = NULL;
static OrtSession*           g_sess     = NULL;
static OrtAllocator*         g_alloc    = NULL;
static OrtMemoryInfo*        g_memInfo  = NULL;

static char g_err[1024];

static int fail(OrtStatus* s, const char* where) {
  if (!s) return 0;
  const char* (*gem)(const OrtStatus*) =
      A(const char* (*)(const OrtStatus*), I_GetErrorMessage);
  snprintf(g_err, sizeof g_err, "%s: %s", where, gem ? gem(s) : "?");
  return 1;
}

/* ===== 对外接口 ===== */

/**
 * 初始化。
 *
 * @param ort_path    onnxruntime 动态库的**绝对路径**（Linux: .so / Windows: .dll）
 * @param model_path  模型文件的**绝对路径**（.onnx）
 * @return 0 成功，非 0 失败（用 bok_embed_error 取原因）
 *
 * 注意：路径必须带目录分隔符。Linux 的 dlopen 只有见到 '/' 才按路径解析，
 * 否则去 ld.so 搜索路径找——应用目录不在其中，必然失败。
 * Windows 的 LoadLibrary 相对路径会先搜应用目录，行为不同但同样建议传绝对路径。
 */
BOK_API int bok_embed_init(const char* ort_path, const char* model_path) {
  if (!ort_path || !model_path) {
    snprintf(g_err, sizeof g_err, "init 参数为空");
    return 1;
  }

  bok_lib_t h = bok_dl_open(ort_path);
  if (h == BOK_LIB_FAILED) {
    snprintf(g_err, sizeof g_err, "加载运行时失败（%s）：%s", ort_path, bok_dl_err());
    return 1;
  }

  typedef void* (*GetApiBaseFn)(void);
  GetApiBaseFn getBase = (GetApiBaseFn)bok_dl_sym(h, "OrtGetApiBase");
  if (!getBase) {
    snprintf(g_err, sizeof g_err, "找不到符号 OrtGetApiBase（%s）", ort_path);
    return 1;
  }

  /*
   * OrtApiBase 的槽位布局：**实测**为 [GetApi, GetVersion]。
   * 官方 onnxruntime_c_api.h 写的是 [GetVersion, GetApi]——照抄会拿到 NULL，
   * 因为这个构建的成员初始化顺序与公开头文件不同。见 docs/本地推理.md。
   */
  uintptr_t* ab = (uintptr_t*)getBase();
  typedef void* (*GetApiFn)(uint32_t);
  g_api = (uintptr_t*)((GetApiFn)ab[0])(23 /* ORT_API_VERSION for 1.28 */);
  if (!g_api) {
    snprintf(g_err, sizeof g_err, "GetApi(23) 返回 NULL");
    return 1;
  }

  if (fail(A(OrtStatus* (*)(int, const char*, OrtEnv**), I_CreateEnv)(3 /* ERROR */, "bok", &g_env), "CreateEnv"))
    return 1;

  OrtSessionOptions* opts = NULL;
  if (fail(A(OrtStatus* (*)(OrtSessionOptions**), 1 /* CreateSessionOptions */)(&opts), "CreateSessionOptions"))
    return 1;

  if (fail(A(OrtStatus* (*)(OrtEnv*, const char*, const OrtSessionOptions*, OrtSession**), I_CreateSession)(g_env, model_path, opts, &g_sess), "CreateSession"))
    return 1;

  if (fail(A(OrtStatus* (*)(OrtAllocator**), I_GetAllocator)(&g_alloc), "GetAllocator"))
    return 1;

  /*
   * CreateCpuMemoryInfo 只接受 3 个参数。
   * 早期误传 4 个（多一个 NULL 当 allocator），导致 out 指针落在 NULL 上，
   * 写 NULL → SIGSEGV。见 docs/本地推理.md。
   */
  if (fail(A(OrtStatus* (*)(int, int, OrtMemoryInfo**), I_CreateCpuMemoryInfo)(1 /* CPU */, 0 /* Default */, &g_memInfo), "CreateCpuMemoryInfo"))
    return 1;

  g_err[0] = '\0';
  return 0;
}

/** 上一次失败的原因（成功时为上一次的错误或空串） */
BOK_API const char* bok_embed_error(void) {
  return g_err;
}

/** 输出向量维度（固定 512，模型决定） */
BOK_API int bok_embed_dim(void) {
  return BOK_DIM;
}

/**
 * 跑一次前向。
 *
 * @param ids       token ids（int32，C 侧转 int64）
 * @param n         序列长度（1..512）
 * @param out       输出缓冲，至少 512 个 float
 * @param use_cls   非 0 取 CLS（last_hidden_state[:,0,:]），否则 mean pooling
 * @return 0 成功
 *
 * 池化口径与 transformers.js 的 {pooling:'mean', normalize:true} 一致：
 * 对全部 token 求平均，再 L2 归一化。
 *
 * 为什么不直接用模型的第二个输出 sentence_embedding：那是训练时定的池化方式，
 * 量化后不保证与 mean pooling 等价；自己算能保证与文档向量同口径。
 */
BOK_API int bok_embed_run(const int32_t* ids, int n, float* out, int use_cls) {
  if (!g_sess) { snprintf(g_err, sizeof g_err, "未初始化（先调 bok_embed_init）"); return 1; }
  if (!ids || !out) { snprintf(g_err, sizeof g_err, "ids/out 为空"); return 1; }
  if (n <= 0 || n > BOK_MAX_SEQ) { snprintf(g_err, sizeof g_err, "序列长度非法：%d", n); return 1; }

  int rc = 1;
  int64_t* ids64 = (int64_t*)malloc(sizeof(int64_t) * (size_t)n);
  int64_t* mask  = (int64_t*)malloc(sizeof(int64_t) * (size_t)n);
  int64_t* types = (int64_t*)calloc((size_t)n, sizeof(int64_t));
  if (!ids64 || !mask || !types) {
    snprintf(g_err, sizeof g_err, "内存不足");
    goto cleanup;
  }

  for (int i = 0; i < n; i++) {
    ids64[i] = ids[i];
    mask[i]  = 1;
    types[i] = 0;
  }

  int64_t shape[2] = { 1, n };

  size_t n_in = 0, n_out = 0;
  if (fail(A(OrtStatus* (*)(const OrtSession*, size_t*), I_SessionGetInputCount)(g_sess, &n_in), "SessionGetInputCount")) goto cleanup;
  if (fail(A(OrtStatus* (*)(const OrtSession*, size_t*), I_SessionGetOutputCount)(g_sess, &n_out), "SessionGetOutputCount")) goto cleanup;

  char* in_names[8]  = {0};
  char* out_names[4] = {0};

  for (size_t i = 0; i < n_in && i < 8; i++)
    if (fail(A(OrtStatus* (*)(const OrtSession*, size_t, OrtAllocator*, char**), I_SessionGetInputName)(g_sess, i, g_alloc, &in_names[i]), "SessionGetInputName")) goto cleanup;
  for (size_t i = 0; i < n_out && i < 4; i++)
    if (fail(A(OrtStatus* (*)(const OrtSession*, size_t, OrtAllocator*, char**), I_SessionGetOutputName)(g_sess, i, g_alloc, &out_names[i]), "SessionGetOutputName")) goto cleanup;

  OrtValue* v_ids = NULL, *v_mask = NULL, *v_type = NULL;
  const OrtValue* in_vals[8] = {0};

  for (size_t i = 0; i < n_in; i++) {
    const char* nm = in_names[i];
    OrtValue**  slot = NULL;
    void*       data = NULL;

    if      (!strcmp(nm, "input_ids"))          { slot = &v_ids;  data = ids64; }
    else if (!strcmp(nm, "attention_mask"))      { slot = &v_mask; data = mask;  }
    else if (!strcmp(nm, "token_type_ids"))      { slot = &v_type; data = types; }
    else {
      snprintf(g_err, sizeof g_err, "未知输入名：%s", nm);
      goto cleanup;
    }

    if (fail(A(OrtStatus* (*)(const OrtMemoryInfo*, void*, size_t, const int64_t*, size_t, int, OrtValue**), I_CreateTensor)
               (g_memInfo, data, sizeof(int64_t) * (size_t)n, shape, 2, BOK_TENSOR_INT64, slot), "CreateTensor"))
      goto cleanup;

    in_vals[i] = *slot;
  }

  OrtValue* out_vals[4] = {0};
  if (fail(A(OrtStatus* (*)(OrtSession*, const OrtRunOptions*, const char* const*, const OrtValue* const*, size_t, const char* const*, size_t, OrtValue**), I_Run)
             (g_sess, NULL, (const char* const*)in_names, in_vals, n_in,
              (const char* const*)out_names, n_out, out_vals), "Run"))
    goto cleanup;

  /* 取第 0 个输出 last_hidden_state */
  OrtTensorTypeAndShapeInfo* info = NULL;
  if (fail(A(OrtStatus* (*)(const OrtValue*, OrtTensorTypeAndShapeInfo**), I_GetTensorTypeAndShape)(out_vals[0], &info), "GetTensorTypeAndShape")) goto cleanup;

  size_t ndim = 0;
  if (fail(A(OrtStatus* (*)(const OrtTensorTypeAndShapeInfo*, size_t*), I_GetDimensionsCount)(info, &ndim), "GetDimensionsCount")) goto cleanup;

  int64_t dims[8] = {0};
  if (fail(A(OrtStatus* (*)(const OrtTensorTypeAndShapeInfo*, int64_t*, size_t), I_GetDimensions)(info, dims, ndim), "GetDimensions")) goto cleanup;

  size_t total = 0;
  if (fail(A(OrtStatus* (*)(const OrtTensorTypeAndShapeInfo*, size_t*), I_GetTensorShapeElementCount)(info, &total), "GetTensorShapeElementCount")) goto cleanup;

  float* data = NULL;
  if (fail(A(OrtStatus* (*)(OrtValue*, void**), I_GetTensorMutableData)(out_vals[0], (void**)&data), "GetTensorMutableData")) goto cleanup;

  /* 期望形状 [1, seq, dim] */
  if (ndim != 3 || dims[0] != 1) {
    snprintf(g_err, sizeof g_err, "输出形状意外：ndim=%zu", ndim);
    goto cleanup;
  }

  const int dim = (int)dims[2];
  const int limit = dim < BOK_DIM ? dim : BOK_DIM;

  if (use_cls) {
    for (int d = 0; d < limit; d++) out[d] = data[d];
  } else {
    const int seq = (int)dims[1];
    for (int d = 0; d < limit; d++) out[d] = 0.0f;
    for (int s = 0; s < seq; s++) {
      const float* row = data + (size_t)s * (size_t)dim;
      for (int d = 0; d < limit; d++) out[d] += row[d];
    }
    if (seq > 0) for (int d = 0; d < limit; d++) out[d] /= (float)seq;
  }

  /* L2 归一化：与 transformers.js 的 normalize:true 同口径 */
  double sum_sq = 0.0;
  for (int d = 0; d < limit; d++) sum_sq += (double)out[d] * (double)out[d];
  if (sum_sq > 0.0) {
    const double inv = 1.0 / sqrt(sum_sq);
    for (int d = 0; d < limit; d++) out[d] = (float)((double)out[d] * inv);
  }

  /* 维度不足时补零（正常不会发生，防御） */
  for (int d = limit; d < BOK_DIM; d++) out[d] = 0.0f;

  g_err[0] = '\0';
  rc = 0;

cleanup:
  free(ids64);
  free(mask);
  free(types);
  return rc;
}
