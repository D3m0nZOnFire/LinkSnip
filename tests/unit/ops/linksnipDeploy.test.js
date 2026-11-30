/**
 * docker/deploy/linksnip-deploy prune: pre-deploy snapshots hold the whole database, so they are kept by number
 * (LINKSNIP_KEEP_SNAPSHOTS, 10) and by age (LINKSNIP_SNAPSHOT_MAX_DAYS, 30), checked nightly from cron as well as at
 * each deploy. Only `prune` is tested here: deploying needs git and Docker.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '../../../docker/deploy/linksnip-deploy');
let tmp, snapshots, env;

const stamp = daysAgo => new Date(Date.now() - daysAgo * 86400000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const snapshot = (daysAgo, suffix = 'v1.0.0') => {
  const name = `${stamp(daysAgo)}-${suffix}`;
  fs.mkdirSync(path.join(snapshots, name, 'failed-state'), { recursive: true });
  fs.writeFileSync(path.join(snapshots, name, 'database.db'), 'db');
  return name;
};
const ls = () => fs.readdirSync(snapshots).sort();
const run = (args, extra = {}) => spawnSync('bash', [SCRIPT, ...args], { env: { ...env, ...extra }, encoding: 'utf8' });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'linksnip-deploy-'));
  snapshots = path.join(tmp, 'snapshots');
  fs.mkdirSync(path.join(tmp, 'linksnip'));
  fs.mkdirSync(snapshots);
  env = {
    PATH: process.env.PATH,
    HOME: tmp,
    LINKSNIP_DIR: path.join(tmp, 'linksnip'),
    LINKSNIP_SNAPSHOTS: snapshots,
    LINKSNIP_DEPLOY_LOG: path.join(tmp, 'deploy.log')
  };
});

afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('linksnip-deploy prune', () => {
  it('deletes snapshots older than 30 days, even when fewer than 10 are left', () => {
    const recent = [snapshot(1), snapshot(29, 'before-restore')];
    snapshot(31);
    snapshot(200, 'v0.9.0');

    const r = run(['prune']);

    expect(r.status).toBe(0);
    expect(ls()).toEqual(recent.sort());
  });

  it('keeps at most 10, newest first', () => {
    const names = Array.from({ length: 12 }, (_, i) => snapshot(i + 1, `v1.0.${i}`));
    expect(run(['prune']).status).toBe(0);
    expect(ls()).toEqual(names.slice(0, 10).sort());
  });

  it('follows LINKSNIP_SNAPSHOT_MAX_DAYS and LINKSNIP_KEEP_SNAPSHOTS', () => {
    const keep = snapshot(2);
    snapshot(3, 'v1.0.1');
    snapshot(6, 'v1.0.2');
    expect(run(['prune'], { LINKSNIP_SNAPSHOT_MAX_DAYS: '5', LINKSNIP_KEEP_SNAPSHOTS: '1' }).status).toBe(0);
    expect(ls()).toEqual([keep]);
  });

  it('leaves folders whose name is not a snapshot time alone', () => {
    snapshot(40);
    fs.mkdirSync(path.join(snapshots, 'notes'));
    expect(run(['prune']).status).toBe(0);
    expect(ls()).toEqual(['notes']);
  });

  it('logs what it deleted', () => {
    const old = snapshot(45);
    run(['prune']);
    expect(fs.readFileSync(env.LINKSNIP_DEPLOY_LOG, 'utf8')).toContain(`deleted snapshot ${old}`);
  });

  it('rejects a limit that is not a whole number', () => {
    snapshot(40);
    const r = run(['prune'], { LINKSNIP_SNAPSHOT_MAX_DAYS: 'abc' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/LINKSNIP_SNAPSHOT_MAX_DAYS/);
    expect(ls()).toHaveLength(1);
  });
});
