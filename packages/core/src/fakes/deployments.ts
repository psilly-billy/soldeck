/** The fake adapters of ../deployments.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { DeploymentExecution, DeploymentExecutionPort, DeploymentLog, JobRolloutHooks, ServiceRolloutHooks } from '../deployments';
import { GitHubProviderAdapter, InvalidDeploymentConfig, MigrationRejected } from '../deployments';

export class FakeGitProviderAdapter extends GitHubProviderAdapter {
  readonly commits = new Map<string, string>();
  constructor(secret = 'test-webhook-secret') { super(secret); }
  override async resolveCommit(repo: string, branch: string) {
    const commit = this.commits.get(repo + ':' + branch);
    if (!commit) throw new InvalidDeploymentConfig('No commit is configured for this branch.');
    return commit;
  }
}

export class FakeDeploymentExecutionAdapter implements DeploymentExecutionPort {
  readonly calls: { phase: 'build' | 'migrate' | 'rollout'; execution: DeploymentExecution }[] = [];
  migrationError?: Error;

  async verifyGitSourceAccess(_execution: DeploymentExecution): Promise<void> {}

  async build(execution: DeploymentExecution, log: DeploymentLog) {
    this.calls.push({ phase: 'build', execution });
    await log('Built ' + execution.commitSha + '\n');
    return { image: 'image:' + execution.commitSha };
  }

  async migrate(execution: DeploymentExecution, job: { name: string }, log: DeploymentLog) {
    this.calls.push({ phase: 'migrate', execution });
    await log('Ran ' + job.name + '\n');
    if (this.migrationError) throw new MigrationRejected(this.migrationError.message);
  }

  async rollout(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks?: JobRolloutHooks) {
    if (hooks && !hooks.checkpoint?.submitted) await hooks.beforeMutation();
    this.calls.push({ phase: 'rollout', execution });
    await log('Rolled out ' + image + '\n');
    return { revisionName: execution.resourceName + '-' + execution.deploymentId.slice(0, 8) };
  }

  async rolloutService(execution: DeploymentExecution, image: string, log: DeploymentLog, hooks: ServiceRolloutHooks) {
    await hooks.beforeMutation?.();
    const result = await this.rollout(execution, image, log);
    return { ...result, promoted: await hooks.allowPromotion() };
  }

}
