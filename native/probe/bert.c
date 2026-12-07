/*
 * bge-small-zh 完整前向：加载模型 → 喂 input_ids → 取 last_hidden_state
 *
 * 这里只验证「引擎能跑」，分词在 TS 侧实现（tokenizer.json 是 WordPiece）。
 * 故 token id 用固定序列，不依赖 tokenizer。
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>

typedef void OrtEnv, OrtSessionOptions, OrtSession, OrtValue, OrtAllocator;
typedef void OrtStatus, OrtMemoryInfo, OrtRunOptions, OrtTensorTypeAndShapeInfo;

enum {
  CreateStatus=0, GetErrorMessage=2, CreateEnv=3, CreateSession=7, Run=9,
  CreateTensor=49, GetTensorMutableData=51, GetAllocator=78,
  SessionGetInputCount=30, SessionGetInputName=36,
  SessionGetOutputCount=31, SessionGetOutputName=37,
  GetTensorTypeAndShape=65, GetTensorShapeElementCount=64,
  GetDimensionsCount=61, GetDimensions=62,
  CreateCpuMemoryInfo=69,
  ReleaseEnv=92, ReleaseSession=95, ReleaseValue=96,
  ReleaseMemoryInfo=94, ReleaseTensorTypeAndShapeInfo=99,
};

static uintptr_t* api;

#define A(type, idx) ((type)api[idx])
#define STR(s) #s

static void die(OrtStatus* s, const char* where) {
  if (!s) return;
  const char* (*gem)(const OrtStatus*) = A(const char*(*)(const OrtStatus*), GetErrorMessage);
  printf("ERR [%s]: %s\n", where, gem(s));
  exit(1);
}

int main(int argc, char** argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  const char* model = argc>1 ? argv[1] : "./models/onnx-community/bge-small-zh-v1.5-ONNX/onnx/model_quantized.onnx";

  void* h = dlopen("./native/libonnxruntime.so", RTLD_NOW);
  if (!h) { printf("dlopen: %s\n", dlerror()); return 1; }
  typedef void* (*Fn)(void);
  Fn getBase = (Fn)dlsym(h, "OrtGetApiBase");
  uintptr_t* ab = (uintptr_t*)getBase();
  typedef void* (*GetApiFn)(uint32_t);
  api = (uintptr_t*)((GetApiFn)ab[0])(23);

  /* --- Env --- */
  OrtEnv* env = NULL;
  die(A(OrtStatus*(*)(int,const char*,OrtEnv**), CreateEnv)(3,"bok",&env), "CreateEnv");
  printf("Env            ✓\n");

  /* --- SessionOptions（索引 1）--- */
  OrtSessionOptions* opts = NULL;
  die(A(OrtStatus*(*)(OrtSessionOptions**), 1)(&opts), "CreateSessionOptions");

  /* --- Session --- */
  OrtSession* sess = NULL;
  die(A(OrtStatus*(*)(OrtEnv*,const char*,const OrtSessionOptions*,OrtSession**), CreateSession)(env, model, opts, &sess), "CreateSession");
  printf("Session        ✓\n");

  /* --- 查 IO --- */
  OrtAllocator* alloc = NULL;
  die(A(OrtStatus*(*)(OrtAllocator**), GetAllocator)(&alloc), "GetAllocator");

  size_t nIn=0, nOut=0;
  die(A(OrtStatus*(*)(const OrtSession*,size_t*), SessionGetInputCount)(sess,&nIn), "inCount");
  die(A(OrtStatus*(*)(const OrtSession*,size_t*), SessionGetOutputCount)(sess,&nOut), "outCount");
  printf("输入 %zu / 输出 %zu\n", nIn, nOut);

  char* inNames[16]; char* outNames[8];
  for (size_t i=0;i<nIn;i++) die(A(OrtStatus*(*)(const OrtSession*,size_t,OrtAllocator*,char**), SessionGetInputName)(sess,i,alloc,&inNames[i]), "inName");
  for (size_t i=0;i<nOut;i++) die(A(OrtStatus*(*)(const OrtSession*,size_t,OrtAllocator*,char**), SessionGetOutputName)(sess,i,alloc,&outNames[i]), "outName");
  for (size_t i=0;i<nIn;i++)  printf("  in[%zu]  = %s\n", i, inNames[i]);
  for (size_t i=0;i<nOut;i++) printf("  out[%zu] = %s\n", i, outNames[i]);

  /* --- 构造输入：seq=8 的假 token --- */
  const int64_t SEQ = 8;
  int64_t ids[8]   = {101, 2323, 7213, 1024, 3368, 1024, 1459, 102};
  int64_t mask[8]  = {1,1,1,1,1,1,1,1};
  int64_t types[8] = {0,0,0,0,0,0,0,0};
  int64_t shape[2] = {1, SEQ};

  OrtMemoryInfo* memInfo = NULL;
  /* CreateCpuMemoryInfo(OrtAllocatorType, OrtMemType, OrtMemoryInfo**)
     OrtAllocatorType: Invalid=-1, Device=0, CPU=1
     OrtMemType:       Default=0
     注意只能三个参数——早先误传四个，out 指针落在 NULL 上，写 NULL 崩溃。 */
  die(A(OrtStatus*(*)(int,int,OrtMemoryInfo**), CreateCpuMemoryInfo)(1, 0, &memInfo), "CpuMemoryInfo");

  OrtValue* vIds=NULL; OrtValue* vMask=NULL; OrtValue* vType=NULL;
  die(A(OrtStatus*(*)(const OrtMemoryInfo*,void*,size_t,const int64_t*,size_t,int,OrtValue**), CreateTensor)(memInfo, ids,   sizeof ids,   shape, 2, 7/*int64*/, &vIds),  "tensor ids");
  die(A(OrtStatus*(*)(const OrtMemoryInfo*,void*,size_t,const int64_t*,size_t,int,OrtValue**), CreateTensor)(memInfo, mask,  sizeof mask,  shape, 2, 7, &vMask), "tensor mask");
  die(A(OrtStatus*(*)(const OrtMemoryInfo*,void*,size_t,const int64_t*,size_t,int,OrtValue**), CreateTensor)(memInfo, types, sizeof types, shape, 2, 7, &vType), "tensor type");
  printf("输入张量       ✓\n");

  /* --- Run --- */
  const char* inN[16]; const char* outN[8];
  const OrtValue* inV[16]; OrtValue* outV[8] = {0};
  for (size_t i=0;i<nIn;i++)  { inN[i]=inNames[i]; }
  for (size_t i=0;i<nOut;i++) { outN[i]=outNames[i]; }
  /* 按名字赋值 */
  for (size_t i=0;i<nIn;i++) {
    if (!strcmp(inNames[i],"input_ids")) inV[i]=vIds;
    else if (!strcmp(inNames[i],"attention_mask")) inV[i]=vMask;
    else if (!strcmp(inNames[i],"token_type_ids")) inV[i]=vType;
    else { printf("未知输入 %s\n", inNames[i]); return 1; }
  }

  OrtStatus* st = A(OrtStatus*(*)(OrtSession*,const OrtRunOptions*,const char*const*,const OrtValue*const*,size_t,const char*const*,size_t,OrtValue**), Run)
      (sess, NULL, inN, inV, nIn, outN, nOut, outV);
  die(st, "Run");
  printf("Run            ✓\n");

  /* --- 读输出形状 --- */
  OrtTensorTypeAndShapeInfo* info = NULL;
  die(A(OrtStatus*(*)(const OrtValue*,OrtTensorTypeAndShapeInfo**), GetTensorTypeAndShape)(outV[0], &info), "GetTensorTypeAndShape");
  size_t ndim=0; die(A(OrtStatus*(*)(const OrtTensorTypeAndShapeInfo*,size_t*), GetDimensionsCount)(info,&ndim), "dimsCount");
  int64_t dims[8]={0};
  die(A(OrtStatus*(*)(const OrtTensorTypeAndShapeInfo*,int64_t*,size_t), GetDimensions)(info,dims,ndim), "dims");
  size_t total=0; die(A(OrtStatus*(*)(const OrtTensorTypeAndShapeInfo*,size_t*), GetTensorShapeElementCount)(info,&total), "elemCount");

  printf("输出形状       [");
  for (size_t i=0;i<ndim;i++) printf("%lld%s", (long long)dims[i], i+1<ndim?",":"");
  printf("]  共 %zu 个 float\n", total);

  /* --- 取数据，打印前几个 --- */
  float* data = NULL;
  die(A(OrtStatus*(*)(OrtValue*,void**), GetTensorMutableData)(outV[0], (void**)&data), "mutableData");
  printf("前 5 个值      %.5f %.5f %.5f %.5f %.5f\n", data[0],data[1],data[2],data[3],data[4]);

  printf("\n★ 推理成功：模型真的跑起来了\n");
  return 0;
}
