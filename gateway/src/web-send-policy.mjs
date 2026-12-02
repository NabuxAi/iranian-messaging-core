// Per-account settings can tighten, never disable, the browser safety ceilings.
export const WEB_SEND_LIMITS = Object.freeze({ maxPerHour: 12, minIntervalSeconds: 20, maxIntervalSeconds: 3600 });
export function validInteger(value, min, max) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
export function webSendPolicy(account) {
  const max = account.web_send_max_per_hour, interval = account.web_send_min_interval_seconds;
  return {
    max_per_hour: validInteger(max,1,WEB_SEND_LIMITS.maxPerHour) ? max : WEB_SEND_LIMITS.maxPerHour,
    min_interval_seconds: validInteger(interval,WEB_SEND_LIMITS.minIntervalSeconds,WEB_SEND_LIMITS.maxIntervalSeconds) ? interval : WEB_SEND_LIMITS.minIntervalSeconds
  };
}
export function webSendAvailability(account, now = Date.now()) {
  const policy=webSendPolicy(account);
  const recent=(Array.isArray(account.web_send_attempts)?account.web_send_attempts:[])
    .filter(t=>Number.isFinite(t)&&t>now-3600_000).sort((a,b)=>a-b);
  const hourly=recent.length>=policy.max_per_hour ? recent[recent.length-policy.max_per_hour]+3600_000-now : 0;
  const interval=recent.length ? recent.at(-1)+policy.min_interval_seconds*1000-now : 0;
  const retryAfter=Math.max(0,Math.ceil(Math.max(hourly,interval)/1000));
  return {policy,recent,retryAfter,remaining:Math.max(0,policy.max_per_hour-recent.length)};
}
