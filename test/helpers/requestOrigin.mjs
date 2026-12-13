export function isAllowedRequestUrl(rawUrl, expectedOrigin) {
  if (rawUrl.startsWith('about:') || rawUrl.startsWith('data:')) return true
  try {
    return new URL(rawUrl).origin === new URL(expectedOrigin).origin
  } catch {
    return false
  }
}
