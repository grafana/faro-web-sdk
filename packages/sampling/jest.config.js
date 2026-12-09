const { jestBaseConfig, jestCoverageConfig } = require('../../jest.config.base.js');

module.exports = {
  ...jestBaseConfig,
  ...jestCoverageConfig('packages/sampling'),
  roots: ['packages/sampling/src'],
  setupFiles: ['<rootDir>/packages/sampling/setup.jest.ts'],
};
