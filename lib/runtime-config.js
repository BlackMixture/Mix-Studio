'use strict';

const fs = require('fs');
const path = require('path');

const INSTALL_SCHEMA_VERSION = 1;
const DEFAULT_POSTHOG_KEY = 'phc_qzCLETwUko4cVG2qQLV8hvcuWvQsiVcTFgXrhNqnK8EW';
const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';

function readJsonFile(file, readFileSync = fs.readFileSync) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function resolvedPath(value, base) {
  const text = String(value || '').trim();
  if (!text) return '';
  return path.resolve(base, text);
}

function analyticsHost(value, useDefault = true) {
  const configured = String(value || '').trim();
  const text = configured || (useDefault ? DEFAULT_POSTHOG_HOST : '');
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function resolveRuntimeConfig(root, options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSync || fs.existsSync;
  const readFileSync = options.readFileSync || fs.readFileSync;
  const appRoot = path.resolve(root);
  const explicitConfig = String(env.MIXBOX_INSTALL_CONFIG || '').trim();
  const bundledConfig = path.join(appRoot, 'install.json');
  const configFile = explicitConfig
    ? path.resolve(explicitConfig)
    : (existsSync(bundledConfig) ? bundledConfig : '');
  const config = configFile ? readJsonFile(configFile, readFileSync) : {};
  const configBase = configFile ? path.dirname(configFile) : appRoot;
  const installMode = String(env.MIXBOX_INSTALL_MODE || config.installMode || (configFile ? 'portable' : 'source'));
  const hasGitCheckout = existsSync(path.join(appRoot, '.git'));
  const update = config.update && typeof config.update === 'object' ? config.update : {};
  const comfy = config.comfy && typeof config.comfy === 'object' ? config.comfy : {};
  const native = config.native && typeof config.native === 'object' ? config.native : {};
  const analytics = config.analytics && typeof config.analytics === 'object' ? config.analytics : {};

  const dataDir = resolvedPath(
    env.MIXBOX_DATA_DIR || config.dataDir || path.join(appRoot, 'data'),
    configBase
  );
  const updatesDir = resolvedPath(
    env.MIXBOX_UPDATES_DIR || config.updatesDir || path.join(dataDir, 'updates'),
    configBase
  );
  const comfyPath = resolvedPath(env.COMFYUI_PATH || comfy.path, configBase);
  const modelsPath = resolvedPath(
    env.COMFYUI_MODELS_DIR || env.COMFYUI_MODEL_ROOT || comfy.modelsPath,
    configBase
  );
  const gitExecutable = resolvedPath(env.MIX_STUDIO_GIT || update.gitExecutable || update.gitPath, configBase);

  return {
    schemaVersion: INSTALL_SCHEMA_VERSION,
    configFile: configFile || null,
    installMode: ['portable', 'desktop'].includes(installMode) ? installMode : 'source',
    appRoot,
    backend: config.backend === 'native' ? 'native' : 'comfy',
    mobile: { enabled: installMode === 'desktop' && config.mobile?.enabled !== false },
    native: {
      pythonPath: resolvedPath(native.pythonPath, configBase),
      inferenceCorePath: resolvedPath(native.inferenceCorePath, configBase),
      workerPath: path.join(appRoot, 'native-engine', 'worker.py'),
      cacheDir: resolvedPath(native.cacheDir || path.join(dataDir, 'native-models'), configBase),
      version: String(native.version || ''),
    },
    dataDir,
    updatesDir,
    update: {
      provider: installMode === 'desktop' ? 'desktop' : (hasGitCheckout ? 'git' : 'unavailable'),
      channel: String(env.MIXBOX_UPDATE_CHANNEL || update.channel || 'main'),
      releaseChannel: ['stable', 'preview', 'development'].includes(env.MIXBOX_RELEASE_CHANNEL || update.releaseChannel)
        ? (env.MIXBOX_RELEASE_CHANNEL || update.releaseChannel) : 'stable',
      gitExecutable,
    },
    comfy: {
      mode: String(env.MIXBOX_COMFY_MODE || comfy.mode || (comfyPath ? 'external' : 'configured')),
      path: comfyPath,
      modelsPath,
      url: String(env.MIXBOX_COMFY_URL || comfy.url || ''),
      pythonPath: resolvedPath(env.COMFYUI_PYTHON || comfy.pythonPath, configBase),
      modelConfigPath: resolvedPath(comfy.modelConfigPath, configBase),
      inputPath: resolvedPath(comfy.inputPath, configBase),
      outputPath: resolvedPath(comfy.outputPath, configBase),
      userPath: resolvedPath(comfy.userPath, configBase),
    },
    analytics: {
      provider: 'posthog',
      key: String(env.MIXBOX_POSTHOG_KEY || analytics.key || DEFAULT_POSTHOG_KEY).trim(),
      host: analyticsHost(env.MIXBOX_POSTHOG_HOST || analytics.host),
    },
  };
}

function publicAnalyticsConfig(runtime) {
  const analytics = runtime && runtime.analytics ? runtime.analytics : {};
  const key = String(analytics.key || '').trim();
  const host = analyticsHost(analytics.host, false);
  return {
    enabled: Boolean(key && host),
    provider: 'posthog',
    key: key && host ? key : '',
    host: key && host ? host : '',
  };
}

function publicRuntimeConfig(runtime) {
  return {
    schemaVersion: runtime.schemaVersion,
    installMode: runtime.installMode,
    backend: runtime.backend,
    dataDir: runtime.dataDir,
    updatesDir: runtime.updatesDir,
    update: {
      provider: runtime.update?.provider || 'unavailable',
      channel: runtime.update?.channel || 'main',
      releaseChannel: runtime.update?.releaseChannel || 'stable',
    },
    comfy: Object.assign({}, runtime.comfy),
  };
}

module.exports = {
  DEFAULT_POSTHOG_HOST,
  DEFAULT_POSTHOG_KEY,
  INSTALL_SCHEMA_VERSION,
  analyticsHost,
  publicAnalyticsConfig,
  readJsonFile,
  resolveRuntimeConfig,
  publicRuntimeConfig,
};
