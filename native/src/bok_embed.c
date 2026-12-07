/*
 * bok_embed —— 用本地 libonnxruntime 跑 bge-small-zh，暴露极简 C ABI 给 Node (bun:ffi)。
 *
 * 为什么自己写：断网环境装不上 onnxruntime-node / @huggingface/transformers，
 * 但系统里（sherpa-onnx 包）有一个完整的 libonnxruntime.so。
 * 它未 strip，符号表能反查 OrtApi 表的索引，故不必依赖官方的 onnxruntime_c_api.h。
 *
 * 设计：只暴露两个函数
 *   bok_embed_init(model_path)            → 0 成功 / 非 0 失败
 *   bok_embed_run(ids, n, out_vec, ...)   → 0 成功 / 非 0 失败
 * 分词留给调用方（JS 里做 WordPiece 更自然）。
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>
#include <math.h>

typedef void OrtEnv, OrtSessionOptions, OrtSession, OrtValue, OrtAllocator;
typedef void OrtStatus, OrtMemoryInfo, OrtRunOptions, OrtTensorTypeAndShapeInfo;

/* OrtApi 表索引：由 native/probe/ort_dump.c 从符号地址反查得出 */
enum {
  I_CreateEnv=3, I_CreateSession=7, I_Run=9, I_GetErrorMessage=2,
  I_CreateTensor=49, I_GetTensorMutableData=51, I_GetAllocator=78,
  I_SessionGetInputCount=30, I_SessionGetInputName=36,
  I_SessionGetOutputCount=31, I_SessionGetOutputName=37,
  I_GetTensorTypeAndShape=65, I_GetTensorShapeElementCount=64,
  I_GetDimensionsCount=61, I_GetDimensions=62,
  I_CreateCpuMemoryInfo=69,
};

#define A(type, idx) ((type)g_api[idx])

static uintptr_t* g_api = NULL;
static OrtEnv*   g_env = NULL;
static OrtSession* g_sess = NULL;
static OrtAllocator* g_alloc = NULL;
static OrtMemoryInfo* g_memInfo = NULL;

static char g_err[1024];

static int fail(OrtStatus* s, const char* where) {
  if (!s) return 0;
  const char* (*gem)(const OrtStatus*) = A(const char*(*)(const OrtStatus*), I_GetErrorMessage);
  snprintf(g_err, sizeof g_err, "%s: %s", where, gem ? gem(s) : "?");
  return 1;
}

/** 加载 ORT 库里所有需要的入口。libpath 可为 NULL（走 dlopen 搜索路径） */
int bok_embed_init(const char* libpath, const char* model_path) {
  /* libpath 指向 ort 库。dlopen 需要带 '/' 的路径才会按路径解析，
     否则会去 ld.so 搜索路径找——仓库 native/ 不在其中，必然失败。
     故调用方必须传绝对路径。 */
  void* h = dlopen(libpath, RTLD_NOW | RTLD_GLOBAL);
  if (!h) {
    snprintf(g_err, sizeof g_err, "dlopen: %s", dlerror());
    return 1;
  }
  typedef void* (*Fn)(void);
  Fn getBase = (Fn)dlsym(h, "OrtGetApiBase");
  if (!getBase) { snprintf(g_err, sizeof g_err, "dlsym OrtGetApiBase 失败"); return 1; }

  /* OrtApiBase 的槽位顺序实测为 [GetApi, GetVersion]（不是官方头文件的顺序） */
  uintptr_t* ab = (uintptr_t*)getBase();
  typedef void* (*GetApiFn)(uint32_t);
  g_api = (uintptr_t*)((GetApiFn)ab[0])(23);
  if (!g_api) { snprintf(g_err, sizeof g_err, "GetApi(23) 返回 NULL"); return 1; }

  if (fail(A(OrtStatus*(*)(int,const char*,OrtEnv**), I_CreateEnv)(3, "bok", &g_env), "CreateEnv")) return 1;

  OrtSessionOptions* opts = NULL;
  if (fail(A(OrtStatus*(*)(OrtSessionOptions**), 1)(&opts), "CreateSessionOptions")) return 1;

  if (fail(A(OrtStatus*(*)(OrtEnv*,const char*,const OrtSessionOptions*,OrtSession**), I_CreateSession)(g_env, model_path, opts, &g_sess), "CreateSession")) return 1;

  if (fail(A(OrtStatus*(*)(OrtAllocator**), I_GetAllocator)(&g_alloc), "GetAllocator")) return 1;
  if (fail(A(OrtStatus*(*)(int,int,OrtMemoryInfo**), I_CreateCpuMemoryInfo)(1, 0, &g_memInfo), "CpuMemoryInfo")) return 1;

  return 0;
}

const char* bok_embed_error(void) { return g_err; }

/** 模型输出维度（bge-small-zh 为 512） */
int bok_embed_dim(void) { return 512; }

/**
 * 跑一次前向。
 *
 * @param ids        token ids（int32，C 侧转 int64）
 * @param n          序列长度
 * @param out        float 输出缓冲，至少 dim 个
 * @param use_cls    非 0 取 last_hidden_state[:,0,:]（CLS），否则对有效 token 做 mean pooling
 * @return 0 成功
 *
 * 注意：模型有两个输出 last_hidden_state [1,seq,512] 与 sentence_embedding。
 * 后者由模型内部池化，但对量化模型不总是可靠，故这里统一从 last_hidden_state 自己算，
 * 与 transformers.js 的 pooling:'mean' 口径一致。
 */
int bok_embed_run(const int32_t* ids, int n, float* out, int use_cls) {
  if (!g_sess) { snprintf(g_err, sizeof g_err, "未初始化"); return 1; }
  if (n <= 0 || n > 512) { snprintf(g_err, sizeof g_err, "序列长度非法: %d", n); return 1; }

  int64_t* ids64 = (int64_t*)malloc(sizeof(int64_t) * (size_t)n);
  int64_t* mask  = (int64_t*)malloc(sizeof(int64_t) * (size_t)n);
  int64_t* types = (int64_t*)calloc((size_t)n, sizeof(int64_t));
  if (!ids64 || !mask || !types) { free(ids64); free(mask); free(types); snprintf(g_err, sizeof g_err, "OOM"); return 1; }
  for (int i = 0; i < n; i++) { ids64[i] = ids[i]; mask[i] = 1; }

  int64_t shape[2] = { 1, n };

  size_t nIn = 0, nOut = 0;
  if (fail(A(OrtStatus*(*)(const OrtSession*,size_t*), I_SessionGetInputCount)(g_sess, &nIn), "inCount")) goto done;
  if (fail(A(OrtStatus*(*)(const OrtSession*,size_t*), I_SessionGetOutputCount)(g_sess, &nOut), "outCount")) goto done;

  char* inNames[8] = {0};
  char* outNames[4] = {0};
  for (size_t i = 0; i < nIn && i < 8; i++)
    if (fail(A(OrtStatus*(*)(const OrtSession*,size_t,OrtAllocator*,char**), I_SessionGetInputName)(g_sess,i,g_alloc,&inNames[i]), "inName")) goto done;
  for (size_t i = 0; i < nOut && i < 4; i++)
    if (fail(A(OrtStatus*(*)(const OrtSession*,size_t,OrtAllocator*,char**), I_SessionGetOutputName)(g_sess,i,g_alloc,&outNames[i]), "outName")) goto done;

  OrtValue* vIds=NULL; OrtValue* vMask=NULL; OrtValue* vType=NULL;
  const OrtValue* inVals[8] = {0};

  for (size_t i = 0; i < nIn; i++) {
    const char* nm = inNames[i];
    OrtValue** slot = NULL;
    void* data = NULL;
    if (!strcmp(nm, "input_ids"))          { slot = &vIds;  data = ids64; }
    else if (!strcmp(nm, "attention_mask")){ slot = &vMask; data = mask;  }
    else if (!strcmp(nm, "token_type_ids")){ slot = &vType; data = types; }
    else { snprintf(g_err, sizeof g_err, "未知输入 %s", nm); goto done; }

    if (fail(A(OrtStatus*(*)(const OrtMemoryInfo*,void*,size_t,const int64_t*,size_t,int,OrtValue**), I_CreateTensor)
              (g_memInfo, data, sizeof(int64_t)*(size_t)n, shape, 2, 7 /*int64*/, slot), "CreateTensor")) goto done;
    inVals[i] = *slot;
  }

  OrtValue* outVals[4] = {0};
  if (fail(A(OrtStatus*(*)(OrtSession*,const OrtRunOptions*,const char*const*,const OrtValue*const*,size_t,const char*const*,size_t,OrtValue**), I_Run)
            (g_sess, NULL, (const char* const*)inNames, inVals, nIn, (const char* const*)outNames, nOut, outVals), "Run")) goto done;

  /* 取第 0 个输出（last_hidden_state） */
  OrtTensorTypeAndShapeInfo* info = NULL;
  if (fail(A(OrtStatus*(*)(const OrtValue*,OrtTensorTypeAndShapeInfo**), I_GetTensorTypeAndShape)(outVals[0], &info), "TypeAndShape")) goto done;

  size_t ndim = 0;
  if (fail(A(OrtStatus*(*)(const OrtTensorTypeAndShapeInfo*,size_t*), I_GetDimensionsCount)(info, &ndim), "dimsCount")) goto done;
  int64_t dims[8] = {0};
  if (fail(A(OrtStatus*(*)(const OrtTensorTypeAndShapeInfo*,int64_t*,size_t), I_GetDimensions)(info, dims, ndim), "dims")) goto done;

  size_t total = 0;
  if (fail(A(OrtStatus*(*)(const OrtTensorTypeAndShapeInfo*,size_t*), I_GetTensorShapeElementCount)(info, &total), "elemCount")) goto done;

  float* data = NULL;
  if (fail(A(OrtStatus*(*)(OrtValue*,void**), I_GetTensorMutableData)(outVals[0], (void**)&data), "mutableData")) goto done;

  /* [1, seq, dim] */
  if (ndim != 3 || dims[0] != 1) { snprintf(g_err, sizeof g_err, "输出形状意外: ndim=%zu", ndim); goto done; }
  int dim = (int)dims[2];

  if (use_cls) {
    for (int d = 0; d < dim && d < 512; d++) out[d] = data[d];
  } else {
    /* mean pooling over seq */
    for (int d = 0; d < dim && d < 512; d++) out[d] = 0.0f;
    for (int s = 0; s < (int)dims[1]; s++)
      for (int d = 0; d < dim && d < 512; d++)
        out[d] += data[(size_t)s * dim + d];
    for (int d = 0; d < dim && d < 512; d++) out[d] /= (float)dims[1];
  }

  /* L2 归一化：与 transformers.js 的 normalize:true 口径一致 */
  double norm = 0;
  for (int d = 0; d < dim && d < 512; d++) norm += (double)out[d] * out[d];
  norm = norm > 0 ? 1.0 / sqrt(norm) : 0.0;
  for (int d = 0; d < dim && d < 512; d++) out[d] = (float)(out[d] * norm);

done:
  free(ids64); free(mask); free(types);
  return g_err[0] ? 1 : 0;
}
