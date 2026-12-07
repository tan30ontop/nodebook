/* 探明 OrtApiBase 的真实布局：把返回值当指针数组，逐个打印槽位。 */
#include <stdio.h>
#include <stdint.h>
#include <dlfcn.h>

int main(void) {
  void* h = dlopen("./native/libonnxruntime.so", RTLD_NOW);
  if (!h) { printf("dlopen FAIL: %s\n", dlerror()); return 1; }

  typedef void* (*Fn)(void);
  Fn getBase = (Fn)dlsym(h, "OrtGetApiBase");
  if (!getBase) { printf("dlsym FAIL\n"); return 1; }

  uintptr_t* base = (uintptr_t*)getBase();
  printf("OrtApiBase* = %p\n", (void*)base);

  for (int i = 0; i < 6; i++) {
    printf("  slot[%d] = %p\n", i, (void*)base[i]);
  }

  /* 关键：确认槽 0 是否真的能当函数调并返回字符串 */
  typedef const char* (*GetVer)(void);
  GetVer gv = (GetVer)base[0];
  const char* v = gv();
  printf("\ncall slot[0] as GetVersion() -> %p %s\n", (void*)v, v ? v : "(NULL)");

  typedef void* (*GetApi)(uint32_t);
  for (uint32_t ver = 1; ver <= 30; ver++) {
    GetApi ga = (GetApi)base[1];
    void* api = ga(ver);
    if (api) { printf("GetApi(%u) -> %p\n", ver, api); break; }
    if (ver == 1) printf("GetApi(1) -> NULL（可能是版本不对或槽位不对）\n");
  }
  return 0;
}
