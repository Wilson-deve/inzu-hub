module.exports = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'type-enum': [
      2,
      'always',
      [
        'feat', // New feature
        'fix', // Bug fix
        'chore', // Tooling, configs, dependencies
        'docs', // Documentation / ADRs / runbooks
        'refactor', // Code restructuring without behavior change
        'test', // Unit, integration, or concurrency tests
        'ci', // GitHub Actions workflows
        'perf', // Performance improvements
        'build', // Docker or build system changes
        'revert', // Revert a previous commit
      ],
    ],
  },
};
