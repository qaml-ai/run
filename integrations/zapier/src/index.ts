import { defineApp, version as platformVersion } from 'zapier-platform-core';
import { handleErrors, includeApiKey } from './api';
import authentication from './authentication';
import sendMessage from './creates/sendMessage';
import upsertAgent from './creates/upsertAgent';
import findAgent from './searches/findAgent';
import findRun from './searches/findRun';
import getHistory from './searches/getHistory';
import agentList from './triggers/agentList';
import modelList from './triggers/modelList';
import runCompleted from './triggers/runCompleted';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const packageJson = require('../package.json') as { version: string };

export default defineApp({
  version: packageJson.version,
  platformVersion,
  authentication,
  beforeRequest: [includeApiKey],
  afterResponse: [handleErrors],
  triggers: {
    [runCompleted.key]: runCompleted,
    [agentList.key]: agentList,
    [modelList.key]: modelList,
  },
  creates: {
    [upsertAgent.key]: upsertAgent,
    [sendMessage.key]: sendMessage,
  },
  searches: {
    [findAgent.key]: findAgent,
    [findRun.key]: findRun,
    [getHistory.key]: getHistory,
  },
});
