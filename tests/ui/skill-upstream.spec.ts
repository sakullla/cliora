import { mock } from '../../scripts/capture-ui-mock.mjs';
import { installPromptFixtureBridge } from '../../scripts/capture-prompt-fixtures.mjs';
import { test, expect } from './sharedPage';

test('remote skills report partial outages and retry just the package that changed after preview', async ({ page }) => {
  await page.addInitScript(mock as (theme: string) => Promise<void>, 'dark');
  await page.addInitScript(installPromptFixtureBridge);
  await page.addInitScript(() => {
    const host = window as any;
    const { invoke } = host.__TAURI_INTERNALS__;
    host.skillBatches = [];
    const skills = ['one', 'two'].map(name => ({ name, subpath: 'tools/' + name, description: name,
      fileCount: 1, digest: name + '-sha', issues: [], source: 'org/repo', changes: [], changedFiles: [], existingDigest: null }));
    const pkg = (index: number) => ({ ...skills[index], id: 'added-' + index, upstreamRepo: 'org/repo', sourceKind: 'github', inLibrary: true });
    host.__TAURI_INTERNALS__.invoke = async (command: string, args: any) => {
      if (command === 'list_skill_packages') {
        const packages = await invoke(command, args);
        return packages.map((item: any) => ({ ...item, upstreamRepo: null, sourceKind: 'https_zip' }));
      }
      if (command === 'check_all_skill_updates') return [{ status: 'error', packageId: 'skill-1', name: 'code-review', error: '暂时离线' }];
      if (command === 'inspect_github_skills') return { repo: 'org/repo', gitRef: 'main', skills };
      if (command === 'preview_github_selection') {
        host.skillBatches.push(args);
        return skills;
      }
      if (command === 'import_github_selection') {
        host.skillBatches.push(args);
        return [{ package: pkg(0) }, { error: '源已改变' }];
      }
      if (command === 'import_github_skill') {
        host.skillBatches.push(args);
        return pkg(1);
      }
      return invoke(command, args);
    };
  });
  await page.goto('/');
  await page.locator('.nav').getByRole('button', { name: '资料库', exact: true }).click();
  await page.getByRole('tab', { name: 'Skill', exact: true }).click();
  await page.getByRole('button', { name: '检查上游更新' }).click();
  await expect(page.getByText(/未能完成检查.*暂时离线/)).toBeVisible();
  await expect(page.getByText('全部远程 Skill 均为最新版本')).toHaveCount(0);
  await page.getByRole('button', { name: '从 GitHub / 公共目录导入', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder(/owner\/repo/).fill('org/repo');
  await dialog.getByRole('button', { name: '扫描仓库' }).click();
  await dialog.getByRole('button', { name: '全选' }).click();
  await dialog.getByRole('button', { name: '预览并导入 (2)' }).click();
  await expect(dialog.getByRole('tab')).toHaveCount(2);
  await dialog.getByRole('button', { name: '确认导入所选 (2)' }).click();
  await expect(dialog.getByText(/two.*源已改变/)).toBeVisible();
  await expect(dialog.getByRole('tab')).toHaveCount(0);
  await dialog.getByRole('button', { name: '确认导入到资料库' }).click();
  await expect(dialog).toHaveCount(0);
  const requests = await page.evaluate(() => (window as any).skillBatches);
  expect(requests).toHaveLength(3);
  expect(requests[0].subpaths).toEqual(['tools/one', 'tools/two']);
  expect(requests[1].selections).toEqual([
    { subpath: 'tools/one', expectedNew: 'one-sha', expectedExisting: null },
    { subpath: 'tools/two', expectedNew: 'two-sha', expectedExisting: null },
  ]);
  expect(requests[2]).toMatchObject({ subpath: 'tools/two', expectedNew: 'two-sha' });
});
