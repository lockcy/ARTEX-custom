export function analysisSucceeded(result) {
  if (result.signal !== null || ![0, 255].includes(result.exitCode)) return false;
  try { return JSON.parse(result.stdout)?.success === true; } catch { return false; }
}
