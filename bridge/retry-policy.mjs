const textOf=value=>typeof value==='string'?value:'';
const validDelay=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:0;

/** Classify only explicit diagnostic strings/codes, never infer from a wrapper's retryable flag. */
export function classifyImageFailure(data={}){
  const diagnostic=[textOf(data.code),textOf(data.errorCode),textOf(data.error)].join(' ');
  const status=Number(data.status);
  const result=(kind,reason)=>({kind,reason,retryAfterMs:validDelay(data.retryAfterMs)});
  // Permanent causes take precedence even when a wrapper also mentions a timeout.
  if(/content[_ -]?(?:policy|filter|blocked)|safety[_ -]?(?:policy|violation|refusal|filter)|policy[_ -]?violation|refusal|(?:content|model).{0,30}(?:refused|rejected)|(?:cannot|can't|unable to)\s+(?:help|assist)|拒绝(?:处理|生成|翻译|请求)|模型拒绝|安全策略|安全政策|内容政策|内容限制|无法协助|不能协助/i.test(diagnostic))return result('permanent','refusal');
  if([401,403].includes(status)||/unauthori[sz]ed|forbidden|permission[_ -]?denied|access[_ -]?denied|auth(?:entication)?[_ -]?(?:required|failed|expired)|invalid[_ -]?(?:api[_ -]?)?key|requires?.{0,15}(?:login|sign[ -]?in|api[ -]?key)|sign[ -]?in.{0,15}(?:required|again)|not logged in|HTTP[ _:]*(?:401|403)\b|(?:连接失败|status(?: code)?)[ :（(]*(?:401|403)\b|未登录|需要.{0,8}登录|请.{0,8}登录|登录.{0,8}(?:失效|过期)|身份验证|认证失败|权限不足|没有权限|无权访问|不允许.{0,8}API\s*Key/i.test(diagnostic))return result('permanent','authentication');
  if(/insufficient[_ -]?quota|quota[_ -]?exceeded|billing[_ -]?hard[_ -]?limit|额度.{0,8}(?:耗尽|用完|不足)/i.test(diagnostic))return result('permanent','quota');
  if([400,404,405,410,413,415,422].includes(status)||/invalid[_ -]?(?:image|input|request|argument)|unsupported|corrupt(?:ed)?[_ -]?image|(?:cannot|failed to) decode|invalid[_ -]?model|duplicate[_ -]?(?:id|identifier)|HTTP[ _:]*(?:400|404|410|413|415|422)\b|无效.{0,8}(?:图片|图像|参数|请求)|(?:图片|图像|参数|请求|格式).{0,8}无效|图片已损坏|无法解码|不支持|编号重复|译文数量或编号不匹配|没有提供.{0,20}(?:模型|gpt-)|未接受指定模型/i.test(diagnostic))return result('permanent','invalid-input');
  if(/TASK_CANCELLED|AbortError|\b(?:cancelled|canceled)\b|用户取消|已取消/i.test(diagnostic))return result('cancelled','user-cancelled');
  if(status===429||/\b429\b|rate[_ -]?limit|too many requests|暂时限流|临时限流|请求过于频繁|请求太频繁/i.test(diagnostic))return result('automatic','rate-limit');
  if(status===408||status===504||/ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT|\b(?:timed out|timeout)\b|超时/i.test(diagnostic))return result('automatic','timeout');
  if([500,502,503].includes(status)||/HTTP[ _:]*(?:500|502|503|504)\b|service[_ -]?unavailable|server.{0,12}(?:overloaded|busy)|temporarily unavailable|bad gateway|RUNTIME_BUSY|CAPACITY_EXCEEDED|翻译通道已满|服务器.{0,8}(?:繁忙|过载)|服务.{0,8}(?:暂时|临时).{0,8}(?:不可用|繁忙)|系统繁忙/i.test(diagnostic))return result('automatic','service-busy');
  if(/E(?:CONNRESET|CONNREFUSED|CONNABORTED|PIPE|AI_AGAIN|NETUNREACH|HOSTUNREACH|NETDOWN)|ERR_(?:NETWORK|NETWORK_CHANGED|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_REFUSED|INTERNET_DISCONNECTED)|NETWORK_ERROR|network(?:\s+request)?\s+(?:error|failed|failure)|failed to fetch|fetch failed|load failed|socket hang up|connection.{0,16}(?:lost|closed|reset|refused|interrupted)|\boffline\b|网络.{0,10}(?:错误|中断|断开|失败|不可用)|连接.{0,10}(?:断开|丢失|中断|关闭|结束|不可用)|本地连接不可用|扩展连接已失效|后台图片执行已停止|receiving end does not exist|message port closed/i.test(diagnostic))return result('automatic','connection');
  return result(data.retryable===true?'limited':'permanent','unknown');
}

export function imageRetryDelay(failures,classification){
  const attempt=Math.max(1,Number.isFinite(failures)?failures:1);
  const exponential=Math.min(60000,2000*2**Math.min(attempt-1,5));
  return Math.max(exponential,classification.reason==='rate-limit'?30000:0,validDelay(classification.retryAfterMs));
}

export function imageRetryStage(classification,delay){
  const reason={connection:'连接暂时中断',timeout:'处理暂时超时','service-busy':'服务暂时繁忙','rate-limit':'暂时限流',unknown:'处理暂时失败'}[classification.reason]||'等待恢复';
  return `${reason}，${Math.ceil(delay/1000)} 秒后自动重试${classification.kind==='limited'?'（最多 3 次）':''}`;
}
