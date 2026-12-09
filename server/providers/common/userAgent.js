/** Identify each provider while keeping the project contact URL consistent. */
export function providerUserAgent(name) {
  return `gods-eye-${name}-proxy/1.0 (+https://github.com/darksarkar28-boop/gods-eye)`;
}
