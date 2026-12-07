import { expect, test } from './fixtures/auth';

// Local fixture shaped like the verified Room 2 R3 row (evidence.elapsed_seconds = 60.116389).
const tableName = 'tapflow_r1_alerts';
const tableEndpoint = `**/rest/v1/${tableName}*`;
const capabilityEndpoint = '**/rest/v1/rpc/tapflow_can_resolve_r1';
const resolveEndpoint = '**/rest/v1/rpc/resolve_tapflow_incident';
const title = 'Continuous Water Usage';
const code = 'R3_CONTINUOUS_WATER_USAGE';
const r3 = {
  id: '501', room_id: 2, code, status: 'ACTIVE', detected_at: '2026-12-07T03:01:00.116389+00:00', resolved_at: null as string | null,
  evidence: {
    room_id: 2, started_at: '2026-12-07T03:00:00+00:00', last_observed_at: '2026-12-07T03:01:00.116389+00:00',
    elapsed_seconds: 60.116389, confirmation_seconds: 60, latest_pulse_hz: 2.4667, minimum_pulse_hz: 0.1,
  },
};
const r1 = {
  id: '500', room_id: 1, status: 'ACTIVE', code: 'R1_MISSING_FLOW_SIGNAL',
  detected_at: '2026-12-07T02:00:00Z', resolved_at: null, evidence: { room_sample_count: 0 },
};
const history = (page: import('@playwright/test').Page) => page.getByRole('table', { name: 'Alert history', exact: true });

test.use({ realtimeEnabled: true });

test('an existing R3 alert loads on page refresh with room, status, detection time and elapsed time', async ({ page }) => {
  const queries: string[] = [];
  await page.route(tableEndpoint, (route) => {
    queries.push(decodeURIComponent(route.request().url()));
    return route.fulfill({ json: [r3, r1] });
  });
  for (const load of [() => page.goto('/alerts'), () => page.reload()]) {
    await load();
    const row = history(page).locator(`tr[data-alert-id="${r3.id}"]`);
    await expect(row.getByText(title, { exact: true })).toBeVisible();
    await expect(row.getByText(code, { exact: true })).toBeVisible();
    await expect(row.getByRole('cell', { name: 'Room 2', exact: true })).toBeVisible();
    await expect(row.getByText('Active', { exact: true })).toBeVisible();
    await expect(row.locator(`td > time[datetime="${r3.detected_at}"]`)).toHaveText("Dec 7, 2026, 11:01 AM");
    await row.getByText('Recorded evidence', { exact: true }).click();
    const elapsed = row.locator('dt', { hasText: 'Elapsed time' }).locator('xpath=following-sibling::dd');
    await expect(elapsed).toHaveText('1 min');
    await expect(history(page).locator('tbody tr')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Alerts, 2 open', exact: true })).toBeVisible();
  }
  // The authoritative read asks Supabase for R3 alongside R1 and R2.
  expect(queries.some((url) => url.includes(`code=in.(R1_MISSING_FLOW_SIGNAL,R2_UNAUTHORIZED_WATER_FLOW,${code})`))).toBe(true);
});

test('a new R3 alert arrives through the shared realtime feed and appears in every view', async ({ page, realtime }) => {
  let records: Record<string, unknown>[] = [r1];
  await page.route(tableEndpoint, (route) => route.fulfill({ json: records }));
  await page.goto('/rooms/room-2');
  await expect.poll(() => realtime.activeAlertCount).toBe(1);
  const joins = realtime.alertJoins.length;
  const related = page.getByRole('region', { name: 'Related alerts', exact: true });
  await expect(related.getByRole('listitem')).toHaveCount(0);

  records = [r3, r1];
  realtime.change(tableName, 'INSERT', r3);
  await expect(related.getByRole('listitem')).toHaveCount(1);
  const item = related.getByRole('listitem').filter({ hasText: title });
  await expect(item).toContainText('Room 2 reported uninterrupted water flow');
  await item.getByText('Recorded evidence', { exact: true }).click();
  await expect(item.getByText('1 min', { exact: true }).first()).toBeVisible();

  const notification = page.getByRole('region', { name: 'Alert notifications', exact: true });
  await expect(notification).toContainText(`${title} · Room 2`);
  await page.getByRole('button', { name: 'Alerts, 2 open', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Alerts preview', exact: true })
    .getByRole('listitem').filter({ hasText: title })).toHaveCount(1);
  expect(realtime.alertJoins).toHaveLength(joins);
});

test('polling discovers an R3 alert when realtime is unavailable', async ({ page, realtime }) => {
  await page.clock.install();
  realtime.acceptJoins = false;
  let records: Record<string, unknown>[] = [];
  await page.route(tableEndpoint, (route) => route.fulfill({ json: records }));
  await page.goto('/alerts');
  await expect(page.getByRole('heading', { name: 'No alert records yet' })).toBeVisible();
  records = [r3];
  await page.clock.fastForward(15_000);
  await expect(page.getByRole('region', { name: 'Alert notifications', exact: true })).toContainText(`${title} · Room 2`);
  await expect(history(page).locator(`tr[data-alert-id="${r3.id}"]`).getByText(title, { exact: true })).toBeVisible();
});

test('staff resolve R3 through the existing RPC and the alert stays in history', async ({ page, auth }) => {
  const remark = 'Closed the Room 2 tap that was left running.';
  const confirmed = {
    ...r3, status: 'RESOLVED', resolved_at: '2026-12-07T03:20:00Z', resolved_by: auth.session.user.id, resolution_remark: remark,
  };
  let records: Record<string, unknown>[] = [r3, r1];
  let mutations = 0;
  await page.route(capabilityEndpoint, (route) => route.fulfill({ json: true }));
  await page.route(tableEndpoint, (route) => route.fulfill({ json: records }));
  await page.route(resolveEndpoint, async (route) => {
    mutations++;
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers().authorization === `Bearer ${auth.session.access_token}`).toBe(true);
    // The dashboard sends exactly the incident ID and the trimmed remark.
    expect(route.request().postDataJSON()).toEqual({ p_incident_id: r3.id, p_remark: remark });
    records = [confirmed, r1];
    await route.fulfill({ json: confirmed });
  });
  await page.goto('/alerts');
  const rowIds = () => history(page).locator('tbody tr').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-alert-id')));
  const row = history(page).locator(`tr[data-alert-id="${r3.id}"]`);
  const log = page.getByRole('region', { name: 'Alert log' }).or(page.locator('.alert-history'));
  await expect(row.getByText('Active', { exact: true })).toBeVisible();
  await expect(log.getByText('2 active', { exact: true })).toBeVisible();
  // Active incidents first, newest first: R3 (03:01) then R1 (02:00).
  await expect.poll(rowIds).toEqual([r3.id, r1.id]);

  await row.getByRole('button', { name: 'Mark as Resolved', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Mark alert as resolved', exact: true });
  await expect(dialog).toContainText(`Room 2 (${title})`);
  await expect(dialog).toContainText(/inspect.*address/i);
  await dialog.getByLabel('Remark (optional)', { exact: true }).fill(`  ${remark}  `);
  await dialog.getByRole('button', { name: 'Mark as Resolved', exact: true }).click();

  // The same incident (same data-alert-id) moves from the active group to resolved history.
  await expect(row.getByText('Resolved', { exact: true })).toBeVisible();
  await expect(row.getByText('Active', { exact: true })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Mark as Resolved', exact: true })).toHaveCount(0);
  await expect(row.locator(`time[datetime="${confirmed.resolved_at}"]`)).toContainText(/Dec 7, 2026.*11:20 AM PHT/);
  await expect(row).toContainText(`Resolved by ${auth.session.user.id}`);
  await expect(row).toContainText(`Remark: ${remark}`);
  await expect.poll(rowIds).toEqual([r1.id, r3.id]);
  await expect(log.getByText('1 active', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Alerts, 1 open', exact: true })).toBeVisible();
  expect(mutations).toBe(1);

  // Room 2's related alerts list only active incidents, so the resolved R3 drops out there.
  await page.goto('/rooms/room-2');
  await expect(page.getByRole('region', { name: 'Related alerts', exact: true }).getByRole('listitem')).toHaveCount(0);
});

test('a server rejection of R3 resolution leaves the alert active and shows the reason', async ({ page }) => {
  await page.route(capabilityEndpoint, (route) => route.fulfill({ json: true }));
  await page.route(tableEndpoint, (route) => route.fulfill({ json: [r3] }));
  await page.route(resolveEndpoint, (route) => route.fulfill({ status: 404, json: { code: 'P0002', message: 'Incident not found' } }));
  await page.goto('/alerts');
  const row = history(page).locator(`tr[data-alert-id="${r3.id}"]`);
  await row.getByRole('button', { name: 'Mark as Resolved', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Mark alert as resolved', exact: true });
  await dialog.getByRole('button', { name: 'Mark as Resolved', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Incident not found');
  await expect(row.getByText('Active', { exact: true })).toBeVisible();
});
