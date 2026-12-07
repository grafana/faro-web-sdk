const { jestBaseConfig, jestCoverageConfig } = require('../../jest.config.base.js');

module.exports = {
  ...jestBaseConfig,
  ...jestCoverageConfig('packages/instrumentation-replay'),
  roots: ['packages/instrumentation-replay/src'],
  testEnvironment: 'jsdom',
};
