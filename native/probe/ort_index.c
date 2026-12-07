#define _GNU_SOURCE
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>

#define ADDR_CREATE_STATUS   0xb2c860ULL
#define ADDR_GET_ERROR_MSG   0xb2aa90ULL
#define ADDR_RELEASE_STATUS  0xb2c950ULL
#define ADDR_CREATE_ENV      0x2d09a0ULL
#define ADDR_CREATE_SESSION  0x2d22a0ULL
#define ADDR_RUN             0x2d58d0ULL
#define ADDR_CREATE_TENSOR   0x2d68f0ULL
#define ADDR_GET_ALLOCATOR   0x350990ULL
#define ADDR_GET_MUT_DATA    0x2d52d0ULL

int main(void) {
  void* h = dlopen("./native/libonnxruntime.so", RTLD_NOW);
  if (!h) { printf("dlopen FAIL: %s\n", dlerror()); return 1; }

  FILE* f = fopen("/proc/self/maps", "r");
  char line[1024];
  uintptr_t base = 0;
  while (fgets(line, sizeof line, f)) {
    if (strstr(line, "libonnxruntime.so")) {
      base = strtoull(line, NULL, 16);
      printf("首个映射: %s", line);
      break;
    }
  }
  fclose(f);
  printf("基址 = 0x%lx\n", base);

  typedef void* (*Fn)(void);
  Fn getBase = (Fn)dlsym(h, "OrtGetApiBase");
  uintptr_t* ab = (uintptr_t*)getBase();
  typedef void* (*GetApiFn)(uint32_t);
  GetApiFn ga = (GetApiFn)ab[0];
  uintptr_t* api = (uintptr_t*)ga(23);
  if (!api) { printf("GetApi(23) NULL\n"); return 1; }

  uintptr_t cs = api[0];
  printf("\napi[0]            = 0x%lx\n", cs);
  printf("base+0xb2c860     = 0x%lx\n", base + ADDR_CREATE_STATUS);

  if (cs != base + ADDR_CREATE_STATUS) {
    printf("→ 推算式基址     = 0x%lx\n", cs - ADDR_CREATE_STATUS);
    base = cs - ADDR_CREATE_STATUS;
  } else {
    printf("→ ✓ 基址正确\n");
  }

  struct { const char* name; uintptr_t off; } want[] = {
    {"CreateStatus",                     ADDR_CREATE_STATUS},
    {"GetErrorMessage",                  ADDR_GET_ERROR_MSG},
    {"ReleaseStatus",                    ADDR_RELEASE_STATUS},
    {"CreateEnv",                        ADDR_CREATE_ENV},
    {"CreateSession",                    ADDR_CREATE_SESSION},
    {"Run",                              ADDR_RUN},
    {"CreateTensorWithDataAsOrtValue",   ADDR_CREATE_TENSOR},
    {"GetAllocatorWithDefaultOptions",   ADDR_GET_ALLOCATOR},
    {"GetTensorMutableData",             ADDR_GET_MUT_DATA},
  };
  int n = (int)(sizeof(want)/sizeof(want[0]));

  printf("\n=== 索引反查 ===\n");
  for (int k = 0; k < n; k++) {
    uintptr_t target = base + want[k].off;
    int found = -1;
    for (int i = 0; i < 400; i++) {
      if (api[i] == target) { found = i; break; }
    }
    printf("  %-32s 索引 = %d\n", want[k].name, found);
  }
  return 0;
}
