/* 最小验证：只调 OrtGetApiBase() -> GetVersion()。
 * OrtApiBase 结构自 ORT 1.0 起稳定：
 *   const char* (*GetVersion)(void);
 *   const OrtApi* (*GetApi)(uint32_t version);
 */
#include <stdio.h>
#include <stdint.h>

typedef struct OrtApiBase OrtApiBase;
typedef struct OrtApi OrtApi;

struct OrtApiBase {
  const char* (*GetVersion)(void);
  const OrtApi* (*GetApi)(uint32_t version);
};

typedef const OrtApiBase* (*OrtGetApiBaseFn)(void);

extern const OrtApiBase* OrtGetApiBase(void);

int main(void) {
  const OrtApiBase* base = OrtGetApiBase();
  if (!base) { printf("FAIL: OrtGetApiBase 返回 NULL\n"); return 1; }
  printf("OrtApiBase = %p\n", (void*)base);
  printf("ORT 版本   = %s\n", base->GetVersion());

  /* ORT_API_VERSION 在 1.28 是 23；试 23 拿表 */
  const OrtApi* api = base->GetApi(23);
  printf("OrtApi(23) = %p\n", (void*)api);
  if (!api) { printf("FAIL: GetApi(23) 返回 NULL\n"); return 1; }
  return 0;
}
