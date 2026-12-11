import { app } from 'electron';
import type { PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { developmentPluginObjectUrlOptions, pluginObjectUrlAllowed } from './downloadCore.js';

export function pluginObjectUrlOptions(): PluginObjectUrlOptions | undefined {
  return developmentPluginObjectUrlOptions(getClientEndpoint('pluginApiBaseUrl'), app.isPackaged === false);
}

export { pluginObjectUrlAllowed };
