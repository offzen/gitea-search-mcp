// v2.0.8 P2：别名与标准调用是两次独立执行，hybrid 降级首行新增的服务端经过时间与向量分支耗时必然不同。
// 只归一化候选中 hybrid 降级首行（【文档/会话混合检索】且含“降级”）里这三个新增计时字段，
// 数字须为既定格式 toFixed(1)（无前导零，如 0.4 / 12.3）；正文、提示行和非降级首行原样保留。
const NUM = '(?:0|[1-9]\\d*)\\.\\d';
const ELAPSED_RE = new RegExp(`；耗时 ${NUM}ms(?=[（）])`);
const VEC_FAIL_RE = new RegExp(`(，向量失败 )${NUM}ms( 后降级）)`);
const VEC_OK_RE = new RegExp(`(（向量 )${NUM}ms(?=[ ，])`);

export function normTiming(text) {
  const t = String(text);
  const nl = t.indexOf('\n');
  const first = nl < 0 ? t : t.slice(0, nl);
  if (!first.startsWith('【文档/会话混合检索】') || !first.includes('降级')) return t;
  const head = first
    .replace(ELAPSED_RE, '；耗时 <ms>ms')
    .replace(VEC_FAIL_RE, '$1<ms>ms$2')
    .replace(VEC_OK_RE, '$1<ms>ms');
  return nl < 0 ? head : head + t.slice(nl);
}
