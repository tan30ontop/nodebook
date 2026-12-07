/*
 * 用反查到的索引，跑一次真实推理。
 * 模型：bge-small-zh quantized，输入 input_ids / attention_mask / token_type_ids（int64）
 * 输出：last_hidden_state [1, seq, 512]
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>

typedef int64_t  onnx_i64;
typedef void     OrtEnv, OrtSessionOptions, OrtSession, OrtValue, OrtAllocator;
typedef void     OrtStatus, OrtMemoryInfo, OrtRunOptions;

/* 索引（上一轮反查所得） */
enum {
  I_CreateStatus = 0,
  I_GetErrorMessage = 2,
  I_CreateEnv = 3,
  I_CreateSession = 7,
  I_Run = 9,
  I_ReleaseStatus = 93,
  I_CreateTensorWithDataAsOrtValue = 49,
  I_GetTensorMutableData = 51,
  I_GetAllocatorWithDefaultOptions = 78,
};

#define API(type, idx) ((type)api[idx])

int main(int argc, char** argv) {
  const char* model = argc > 1 ? argv[1] : "./models/onnx-community/bge-small-zh-v1.5-ONNX/onnx/model_quantized.onnx";

  void* h = dlopen("./native/libonnxruntime.so", RTLD_NOW);
  if (!h) { printf("dlopen: %s\n", dlerror()); return 1; }

  typedef void* (*Fn)(void);
  Fn getBase = (Fn)dlsym(h, "OrtGetApiBase");
  uintptr_t* ab = (uintptr_t*)getBase();
  typedef void* (*GetApiFn)(uint32_t);
  uintptr_t* api = (uintptr_t*)((GetApiFn)ab[0])(23);
  if (!api) { printf("api NULL\n"); return 1; }

  /* 错误处理：任何 OrtApi 返回 OrtStatus* 的函数，非 NULL 即错误 */
  #define CHECK(stmt, label) do { \
    OrtStatus* _s = (stmt); \
    if (_s) { \
      const char* (*gem)(const OrtStatus*) = API(const char*(*)(const OrtStatus*), I_GetErrorMessage); \
      printf("ERR %s: %s\n", label, gem(_s)); \
      return 1; \
    } \
  } while (0)

  printf("模型：%s\n", model);

  OrtEnv* env = NULL;
  CHECK(API(OrtStatus*(*)(int, const char*, OrtEnv**), I_CreateEnv)(3 /*ORT_LOGGING_LEVEL_ERROR*/, "bok", &env), "CreateEnv");
  printf("  ✓ Env = %p\n", (void*)env);

  /* SessionOptions —— 索引未反查，先跳过用默认？
     不行，CreateSession 需要 options。索引应为 1。 */
  OrtSessionOptions* opts = NULL;
  CHECK(API(OrtStatus*(*)(OrtSessionOptions**), 1)(&opts), "CreateSessionOptions");
  printf("  ✓ SessionOptions = %p\n", (void*)opts);

  OrtSession* sess = NULL;
  CHECK(API(OrtStatus*(*)(OrtEnv*, const char*, const OrtSessionOptions*, OrtSession**), I_CreateSession)(env, model, opts, &sess), "CreateSession");
  printf("  ✓ Session = %p\n", (void*)sess);

  /* 查输入输出名 */
  OrtAllocator* alloc = NULL;
  CHECK(API(OrtStatus*(*)(OrtAllocator**), I_GetAllocatorWithDefaultOptions)(&alloc), "GetAllocator");

  size_t nIn = 0, nOut = 0;
  CHECK(API(OrtStatus*(*)(const OrtSession*, size_t*), 33)(sess, &nIn), "SessionGetInputCount");
  CHECK(API(OrtStatus*(*)(const OrtSession*, size_t*), 35)(sess, &nOut), "SessionGetOutputCount");
  printf("  ✓ 输入 %zu 个，输出 %zu 个\n", nIn, nOut);

  for (size_t i = 0; i < nIn; i++) {
    char* nm = NULL;
    OrtStatus* st = API(OrtStatus*(*)(const OrtSession*, size_t, OrtAllocator*, char**), 34)(sess, i, alloc, &nm);
    printf("     in[%zu] = %s (%s)\n", i, st ? "(err)" : nm, st ? "" : "ok");
  }
  for (size_t i = 0; i < nOut; i++) {
    char* nm = NULL;
    OrtStatus* st = API(OrtStatus*(*)(const OrtSession*, size_t, OrtAllocator*, char**), 36)(sess, i, alloc, &nm);
    printf("     out[%zu] = %s (%s)\n", i, st ? "(err)" : nm, st ? "" : "ok");
  }
  return 0;
}
