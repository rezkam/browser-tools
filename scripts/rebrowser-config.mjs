// Effective defaults of the pinned browser client. Reject overrides rather than
// mutating the caller's environment or inheriting a different client mode.
export const rebrowserConfig = Object.freeze({
  REBROWSER_PATCHES_RUNTIME_FIX_MODE: 'addBinding',
  REBROWSER_PATCHES_UTILITY_WORLD_NAME: 'util',
  REBROWSER_PATCHES_SOURCE_URL: '',
  REBROWSER_PATCHES_WEBDRIVER_FIX: '1',
  REBROWSER_PATCHES_DEBUG: '',
});

export function assertRebrowserConfig(env = process.env) {
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith('REBROWSER_PATCHES_')) continue;
    if (!Object.hasOwn(rebrowserConfig, key) || value !== rebrowserConfig[key]) {
      throw new Error(`Unsupported browser client configuration: ${key}; unset this override.`);
    }
  }
  return rebrowserConfig;
}
