#define _GNU_SOURCE
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>

int main(int argc, char** argv) {
  void* h = dlopen("./native/libonnxruntime.so", RTLD_NOW);
  if (!h) { printf("dlopen: %s\n", dlerror()); return 1; }

  FILE* f = fopen("/proc/self/maps", "r");
  char line[1024];
  uintptr_t base = 0;
  while (fgets(line, sizeof line, f))
    if (strstr(line, "libonnxruntime.so")) { base = strtoull(line, NULL, 16); break; }
  fclose(f);

  typedef void* (*Fn)(void);
  Fn getBase = (Fn)dlsym(h, "OrtGetApiBase");
  uintptr_t* ab = (uintptr_t*)getBase();
  typedef void* (*GetApiFn)(uint32_t);
  uintptr_t* api = (uintptr_t*)((GetApiFn)ab[0])(23);

  /* 文件名 → 地址表（由 nm 生成，这里内联） */
  struct { const char* name; uintptr_t off; } t[] = {
    {"CreateStatus",0xb2c860},{"GetErrorMessage",0xb2aa90},{"ReleaseStatus",0xb2c950},
    {"CreateEnv",0x2d09a0},{"CreateSession",0x2d22a0},{"Run",0x2d58d0},
    {"CreateTensorWithDataAsOrtValue",0x2d68f0},{"GetAllocatorWithDefaultOptions",0x350990},
    {"GetTensorMutableData",0x2d52d0},
    {"SessionGetInputCount",0x2d19a0},{"SessionGetInputName",0x2d1a40},
    {"SessionGetOutputCount",0x2d1b60},{"SessionGetOutputName",0x2d1c00},
    {"GetTensorTypeAndShape",0xb90450},{"GetTensorShapeElementCount",0xb89ce0},
    {"GetDimensionsCount",0xb87530},{"GetDimensions",0xb87710},
    {"CreateCpuMemoryInfo",0x4c2760},{"ReleaseTensorTypeAndShapeInfo",0xb87600},
    {"ReleaseMemoryInfo",0xb15a60},{"ReleaseEnv",0x2e0be0},
    {"ReleaseSessionOptions",0x32fbc0},{"ReleaseSession",0x2e0ba0},
    {"ReleaseValue",0x2df6b0},{"ReleaseAllocator",0x33c690},
  };
  int n = sizeof(t)/sizeof(t[0]);

  printf("{\n");
  for (int k = 0; k < n; k++) {
    uintptr_t target = base + t[k].off;
    int found = -1;
    for (int i = 0; i < 400; i++) if (api[i] == target) { found = i; break; }
    printf("  \"%s\": %d%s\n", t[k].name, found, k == n-1 ? "" : ",");
  }
  printf("}\n");
  return 0;
}
