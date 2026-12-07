#include <stdio.h>
#include <stdint.h>
#include <dlfcn.h>

int main(void) {
  void* h = dlopen("./native/libonnxruntime.so", RTLD_NOW);
  typedef void* (*Fn)(void);
  Fn getBase = (Fn)dlsym(h, "OrtGetApiBase");
  uintptr_t* base = (uintptr_t*)getBase();

  printf("base = %p\n", (void*)base);
  printf("slot[0] = %p\n", (void*)base[0]);
  printf("slot[1] = %p\n", (void*)base[1]);

  /* 假设 1：槽0=GetApi, 槽1=GetVersion */
  typedef void* (*GetApi)(uint32_t);
  typedef const char* (*GetVer)(void);

  printf("\n--- 假设 A: slot[0]=GetApi, slot[1]=GetVersion ---\n");
  GetVer vA = (GetVer)base[1];
  const char* sA = vA();
  printf("  GetVersion() -> %s\n", sA ? sA : "(NULL)");

  GetApi aA = (GetApi)base[0];
  void* apiA = aA(23);
  printf("  GetApi(23) -> %p\n", apiA);

  if (apiA) {
    /* OrtApi 的第一个成员是 CreateStatus（1.0 起恒定） */
    uintptr_t* t = (uintptr_t*)apiA;
    printf("  OrtApi[0] (CreateStatus?) = %p\n", (void*)t[0]);
    printf("  OrtApi[1] = %p\n", (void*)t[1]);
    printf("  OrtApi[2] = %p\n", (void*)t[2]);
  }
  return 0;
}
