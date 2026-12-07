# 探针编译。这些程序用于「从符号表反查 OrtApi 索引」——
# 断网环境没有 onnxruntime_c_api.h，故必须先探明布局。
#
# 用法：make  （产物被 .gitignore 排除，源码入库）

CC ?= gcc
CFLAGS ?= -O2
LDFLAGS = -ldl -lm

PROBES = ort_version ort_layout ort_swap ort_index ort_dump ort_run bert

all: $(PROBES)

%: %.c
	$(CC) $(CFLAGS) -o $@ $< $(LDFLAGS)

clean:
	rm -f $(PROBES)

.PHONY: all clean
