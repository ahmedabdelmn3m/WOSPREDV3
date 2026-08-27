(function () {
  'use strict';

  const SECOND = 1000;
  const STORAGE_KEY = 'wos-war-machine-v1';
  const SAFETY_PRESETS = [0, 1, 3, 5, 6, 7];

  function parseDuration(value) {
    const match = String(value ?? '').trim().match(/^(\d{1,3}):([0-5]\d)$/);
    if (!match) return null;
    return Number(match[1]) * 60 + Number(match[2]);
  }

  function formatDuration(totalSeconds, options = {}) {
    if (!Number.isFinite(totalSeconds)) return '--:--';
    const rounded = Math.max(0, Math.round(Math.abs(totalSeconds)));
    const minutes = Math.floor(rounded / 60);
    const seconds = rounded % 60;
    const sign = options.signed && totalSeconds < 0 ? '-' : '';
    return `${sign}${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  function formatClock(timestamp) {
    if (!Number.isFinite(timestamp)) return '--:--:--';
    return new Date(timestamp).toLocaleTimeString([], {
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
  }

  function computeEnemyStartFromRemaining(t0, observationTimestamp, gatheringSec, remainingSec) {
    if (![t0, observationTimestamp, gatheringSec, remainingSec].every(Number.isFinite)) return null;
    if (gatheringSec < 0 || remainingSec < 0 || remainingSec > gatheringSec) return null;
    const elapsedGatheringMs = (gatheringSec - remainingSec) * SECOND;
    const estimatedStart = observationTimestamp - elapsedGatheringMs;
    return { estimatedStart, offsetMs: estimatedStart - t0 };
  }

  function computeEnemyImpact(t0, enemy, gatheringSec) {
    if (!Number.isFinite(t0) || !Number.isFinite(gatheringSec) || !Number.isFinite(enemy.marchSec)) return NaN;
    return t0 + (Number(enemy.offsetMs) || 0) + (gatheringSec + enemy.marchSec) * SECOND;
  }

  function sortEnemyChain(enemies, t0, gatheringSec) {
    return enemies
      .filter((enemy) => enemy.enabled !== false)
      .map((enemy, index) => ({
        ...enemy,
        impactMs: computeEnemyImpact(t0, enemy, gatheringSec),
        sourceOrder: Number.isFinite(enemy.order) ? enemy.order : index,
      }))
      .filter((enemy) => Number.isFinite(enemy.impactMs))
      .sort((a, b) => a.impactMs - b.impactMs || a.sourceOrder - b.sourceOrder || String(a.name).localeCompare(String(b.name)));
  }

  function computeAfterChainTarget(enemyChain, safetyGapSec) {
    if (!enemyChain.length) return NaN;
    return Math.max(...enemyChain.map((enemy) => enemy.impactMs)) + safetyGapSec * SECOND;
  }

  function computeFriendlyLaunchSchedule(friendlyLeaders, firstTargetImpactMs, impactGapSec, gatheringSec) {
    return friendlyLeaders
      .filter((leader) => leader.enabled !== false)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((leader, impactOrder) => {
        const targetImpactMs = firstTargetImpactMs + impactOrder * impactGapSec * SECOND;
        const launchMs = targetImpactMs - (gatheringSec + leader.marchSec) * SECOND;
        return { ...leader, impactOrder, targetImpactMs, launchMs };
      });
  }

  function sortFriendlyExecution(schedule) {
    return [...schedule].sort((a, b) => a.launchMs - b.launchMs || a.impactOrder - b.impactOrder);
  }

  function computeMinimumFeasibleShift(schedule, nowMs, bufferSec = 1) {
    if (!schedule.length || !Number.isFinite(nowMs)) return { shiftMs: 0, blocker: null };
    let blocker = null;
    let shiftMs = 0;
    schedule.forEach((item) => {
      const needed = nowMs + bufferSec * SECOND - item.launchMs;
      if (needed > shiftMs) {
        shiftMs = needed;
        blocker = item;
      }
    });
    return { shiftMs: Math.max(0, Math.ceil(shiftMs / SECOND) * SECOND), blocker };
  }

  function findCutChainWindows(enemyChain) {
    const sorted = [...enemyChain].sort((a, b) => a.impactMs - b.impactMs || a.sourceOrder - b.sourceOrder);
    return sorted.slice(0, -1).map((after, index) => {
      const before = sorted[index + 1];
      return {
        key: `${after.id}|${before.id}`,
        after,
        before,
        startMs: after.impactMs,
        endMs: before.impactMs,
        gapMs: before.impactMs - after.impactMs,
      };
    });
  }

  function shiftSchedule(schedule, shiftMs) {
    return schedule.map((item) => ({
      ...item,
      launchMs: item.launchMs + shiftMs,
      targetImpactMs: item.targetImpactMs + shiftMs,
    }));
  }

  function uid(prefix) {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return `${prefix}-${crypto.randomUUID()}`;
    return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function defaultFriendly() {
    return [
      { id: uid('friendly'), name: 'Counter 1', group: 'Counter Alliance', marchSec: 35, enabled: true, order: 0 },
    ];
  }

  function defaultEnemies() {
    return [
      { id: uid('enemy'), name: 'Enemy 1', marchSec: 43, offsetMs: 0, enabled: true, order: 0 },
    ];
  }

  function defaultState() {
    return {
      version: 1,
      friendly: defaultFriendly(),
      enemies: defaultEnemies(),
      config: {
        gatheringSec: 300,
        strategy: 'defend',
        safetyGapSec: 6,
        friendlyGapSec: 1,
        cutEntryGapSec: 1,
        preNextMarginSec: 1,
        selectedWindowKey: '',
      },
      session: {
        t0: null,
        active: false,
        frozen: false,
        frozenPlan: null,
        planShiftMs: 0,
        shiftReason: '',
        launched: {},
        generatedPlan: '',
      },
    };
  }

  function normalizeOrders(items) {
    return items.map((item, index) => ({ ...item, order: index }));
  }

  function sanitizeState(candidate) {
    const base = defaultState();
    if (!candidate || typeof candidate !== 'object') return base;
    const friendly = Array.isArray(candidate.friendly) ? candidate.friendly : base.friendly;
    const enemies = Array.isArray(candidate.enemies) ? candidate.enemies : base.enemies;
    return {
      ...base,
      ...candidate,
      friendly: normalizeOrders(friendly.map((item, index) => ({
        id: item.id || uid('friendly'),
        name: String(item.name || `Leader ${index + 1}`),
        group: String(item.group || 'Counter Alliance'),
        marchSec: Number.isFinite(Number(item.marchSec)) ? Math.max(0, Math.round(Number(item.marchSec))) : 0,
        enabled: item.enabled !== false,
      }))),
      enemies: normalizeOrders(enemies.map((item, index) => ({
        id: item.id || uid('enemy'),
        name: String(item.name || `Enemy ${index + 1}`),
        marchSec: Number.isFinite(Number(item.marchSec)) ? Math.max(0, Math.round(Number(item.marchSec))) : 0,
        offsetMs: Number.isFinite(Number(item.offsetMs)) ? Math.round(Number(item.offsetMs)) : 0,
        enabled: item.enabled !== false,
      }))),
      config: { ...base.config, ...(candidate.config || {}) },
      session: { ...base.session, ...(candidate.session || {}), launched: candidate.session?.launched || {} },
    };
  }

  function runDeterministicTests() {
    const failures = [];
    const assert = (condition, label) => { if (!condition) failures.push(label); };
    const t0 = 0;
    const enemies = [
      { id: 'e1', name: 'E1', marchSec: 43, offsetMs: 0, enabled: true, order: 0 },
      { id: 'e2', name: 'E2', marchSec: 38, offsetMs: 0, enabled: true, order: 1 },
      { id: 'e3', name: 'E3', marchSec: 51, offsetMs: 0, enabled: true, order: 2 },
    ];
    const chain = sortEnemyChain(enemies, t0, 300);
    assert(chain.map((item) => item.name).join(',') === 'E2,E1,E3', 'enemy impact order');
    assert(chain.map((item) => item.impactMs / SECOND).join(',') === '338,343,351', 'enemy impact seconds');
    const firstTarget = computeAfterChainTarget(chain, 6);
    assert(firstTarget / SECOND === 357, 'first friendly target');
    const friendly = [
      { id: 'b1', name: 'B1', marchSec: 35, enabled: true, order: 0 },
      { id: 'b2', name: 'B2', marchSec: 42, enabled: true, order: 1 },
      { id: 'b3', name: 'B3', marchSec: 29, enabled: true, order: 2 },
    ];
    const schedule = computeFriendlyLaunchSchedule(friendly, firstTarget, 1, 300);
    assert(schedule.map((item) => item.targetImpactMs / SECOND).join(',') === '357,358,359', 'friendly target seconds');
    const execution = sortFriendlyExecution(schedule);
    assert(execution.map((item) => item.name).join(',') === 'B2,B1,B3', 'friendly launch order');
    assert(execution.map((item) => item.launchMs / SECOND).join(',') === '16,22,30', 'friendly launch seconds');
    const calibration = computeEnemyStartFromRemaining(1_000_000, 1_024_000, 300, 276);
    assert(calibration && calibration.offsetMs === 0, 'remaining gathering calibration');
    const negative = computeEnemyStartFromRemaining(1_000_000, 1_003_000, 300, 290);
    assert(negative && negative.offsetMs === -7000, 'negative calibration offset');
    assert(parseDuration('05:00') === 300 && parseDuration('5:60') === null, 'duration parsing');
    assert(findCutChainWindows(chain).map((item) => item.gapMs / SECOND).join(',') === '5,8', 'cut windows');
    return { passed: failures.length === 0, failures, assertions: 9 };
  }

  const api = {
    parseDuration,
    formatDuration,
    computeEnemyStartFromRemaining,
    computeEnemyImpact,
    sortEnemyChain,
    computeAfterChainTarget,
    computeFriendlyLaunchSchedule,
    computeMinimumFeasibleShift,
    findCutChainWindows,
    runDeterministicTests,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
    if (typeof require !== 'undefined' && require.main === module) {
      const result = runDeterministicTests();
      if (!result.passed) {
        console.error(`War Machine deterministic QA FAIL: ${result.failures.join(', ')}`);
        process.exitCode = 1;
      } else {
        console.log(`War Machine deterministic QA PASS (${result.assertions} assertions)`);
      }
    }
  }
  if (typeof window !== 'undefined') window.WarMachine = api;
  if (typeof document === 'undefined') return;

  let state = loadState();
  let toastTimer = null;

  function $(id) { return document.getElementById(id); }
  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
    })[char]);
  }

  function loadState() {
    try { return sanitizeState(JSON.parse(localStorage.getItem(STORAGE_KEY))); }
    catch { return defaultState(); }
  }

  function saveState() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
    catch (error) { showAlert(`Could not save on this device: ${error.message}`); }
  }

  function toast(message) {
    $('toast').textContent = message;
    $('toast').classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2200);
  }

  function showAlert(message) {
    $('alertBox').textContent = message;
    $('alertBox').hidden = !message;
  }

  function validateState() {
    const errors = [];
    if (!state.friendly.some((leader) => leader.enabled)) errors.push('Enable at least one friendly rally leader.');
    if (!state.enemies.some((enemy) => enemy.enabled)) errors.push('Add or enable at least one enemy rally.');
    if (!Number.isInteger(state.config.gatheringSec) || state.config.gatheringSec <= 0) errors.push('Enter a valid gathering duration as MM:SS.');
    state.friendly.forEach((leader) => {
      if (leader.enabled && !Number.isFinite(leader.marchSec)) errors.push(`${leader.name || 'Friendly leader'} is missing a march time.`);
    });
    state.enemies.forEach((enemy) => {
      if (enemy.enabled && !Number.isFinite(enemy.marchSec)) errors.push(`${enemy.name || 'Enemy'} is missing a march time.`);
    });
    return errors;
  }

  function selectedSafetyGap() {
    return Math.max(0, Math.round(Number(state.config.safetyGapSec) || 0));
  }

  function buildPlan(nowMs, autoFeasible = false) {
    if (!state.session.active || !Number.isFinite(state.session.t0)) return null;
    const errors = validateState();
    if (errors.length) return { valid: false, errors, enemyChain: [], schedule: [], execution: [] };
    const enemyChain = sortEnemyChain(state.enemies, state.session.t0, state.config.gatheringSec);
    const friendly = state.friendly.filter((leader) => leader.enabled);
    let schedule = [];
    let shiftMs = autoFeasible ? 0 : Math.max(0, Number(state.session.planShiftMs) || 0);
    let shiftReason = autoFeasible ? '' : String(state.session.shiftReason || '');
    let valid = true;
    let warning = '';
    let modeMeta = {};

    if (state.config.strategy === 'cut') {
      const windows = findCutChainWindows(enemyChain);
      const selected = windows.find((windowItem) => windowItem.key === state.config.selectedWindowKey) || windows[0];
      if (!selected) {
        return { valid: false, errors: ['CUT CHAIN requires at least two enemy impact times.'], enemyChain, schedule: [], execution: [], windows };
      }
      const entryGapSec = Math.max(0, Number(state.config.cutEntryGapSec) || 0);
      const impactGapSec = Math.max(0, Number(state.config.friendlyGapSec) || 0);
      const marginSec = Math.max(0, Number(state.config.preNextMarginSec) || 0);
      const firstTarget = selected.startMs + entryGapSec * SECOND;
      const latestAllowed = selected.endMs - marginSec * SECOND;
      const unshifted = computeFriendlyLaunchSchedule(friendly, firstTarget, impactGapSec, state.config.gatheringSec);
      const feasibility = computeMinimumFeasibleShift(unshifted, nowMs);
      if (autoFeasible) {
        shiftMs = feasibility.shiftMs;
        shiftReason = shiftMs ? `${feasibility.blocker?.name || 'A leader'} can no longer reach the original target.` : '';
      }
      schedule = shiftSchedule(unshifted, shiftMs);
      const lastImpact = Math.max(...schedule.map((item) => item.targetImpactMs));
      valid = lastImpact <= latestAllowed;
      if (!valid) {
        const overBy = Math.ceil((lastImpact - latestAllowed) / SECOND);
        warning = `WINDOW TOO SMALL — the chain exceeds the safe window by ${overBy}s.`;
      }
      modeMeta = { windows, selectedWindow: selected, firstTarget, latestAllowed, entryGapSec, marginSec };
    } else {
      const safetyGapSec = selectedSafetyGap();
      const firstTarget = computeAfterChainTarget(enemyChain, safetyGapSec);
      const unshifted = computeFriendlyLaunchSchedule(
        friendly,
        firstTarget,
        Math.max(0, Number(state.config.friendlyGapSec) || 0),
        state.config.gatheringSec,
      );
      const feasibility = computeMinimumFeasibleShift(unshifted, nowMs);
      if (autoFeasible) {
        shiftMs = feasibility.shiftMs;
        shiftReason = shiftMs ? `${feasibility.blocker?.name || 'A leader'} can no longer reach the original target.` : '';
      }
      schedule = shiftSchedule(unshifted, shiftMs);
      modeMeta = { enemyEnd: enemyChain[enemyChain.length - 1].impactMs, firstTarget, safetyGapSec };
    }

    return {
      valid,
      errors: [],
      warning,
      strategy: state.config.strategy,
      enemyChain,
      schedule,
      execution: sortFriendlyExecution(schedule),
      shiftMs,
      shiftReason,
      gatheringSec: state.config.gatheringSec,
      friendlyGapSec: Math.max(0, Number(state.config.friendlyGapSec) || 0),
      calculatedAt: nowMs,
      ...modeMeta,
    };
  }

  function activePlan(nowMs = Date.now()) {
    if (state.session.frozen && state.session.frozenPlan) return state.session.frozenPlan;
    return buildPlan(nowMs, false);
  }

  function recalculatePlan(reason = '') {
    if (!state.session.active || state.session.frozen) {
      saveState();
      renderAll();
      return;
    }
    const plan = buildPlan(Date.now(), true);
    state.session.planShiftMs = plan?.shiftMs || 0;
    state.session.shiftReason = plan?.shiftReason || reason;
    state.session.generatedPlan = '';
    saveState();
    renderAll();
  }

  function friendlyRow(leader, index) {
    const frozen = state.session.frozen ? 'disabled' : '';
    return `<div class="editor-row ${leader.enabled ? '' : 'disabled'}" data-friendly-id="${escapeHtml(leader.id)}">
      <label class="enable-field">ON<input data-field="enabled" type="checkbox" ${leader.enabled ? 'checked' : ''} ${frozen}></label>
      <label>Name<input data-field="name" value="${escapeHtml(leader.name)}" ${frozen}></label>
      <label>Alliance / Group<select data-field="group" ${frozen}>
        <option ${leader.group === 'Counter Alliance' ? 'selected' : ''}>Counter Alliance</option>
        <option ${leader.group === 'Main Alliance' ? 'selected' : ''}>Main Alliance</option>
        <option ${leader.group === 'Other' ? 'selected' : ''}>Other</option>
      </select></label>
      <label>March MM:SS<input data-field="march" class="duration-input" inputmode="numeric" value="${formatDuration(leader.marchSec)}" ${frozen}></label>
      <div class="row-actions">
        <button class="icon-btn" data-action="up" type="button" title="Move up" ${index === 0 || frozen ? 'disabled' : ''}>↑</button>
        <button class="icon-btn" data-action="down" type="button" title="Move down" ${index === state.friendly.length - 1 || frozen ? 'disabled' : ''}>↓</button>
        <button class="icon-btn delete" data-action="delete" type="button" title="Delete" ${frozen}>×</button>
      </div>
    </div>`;
  }

  function enemyRow(enemy, index) {
    const frozen = state.session.frozen ? 'disabled' : '';
    return `<div class="editor-row ${enemy.enabled ? '' : 'disabled'}" data-enemy-id="${escapeHtml(enemy.id)}">
      <label class="enable-field">ON<input data-field="enabled" type="checkbox" ${enemy.enabled ? 'checked' : ''} ${frozen}></label>
      <label>Name<input data-field="name" value="${escapeHtml(enemy.name)}" ${frozen}></label>
      <label>March MM:SS<input data-field="march" class="duration-input" inputmode="numeric" value="${formatDuration(enemy.marchSec)}" ${frozen}></label>
      <label>Start offset (sec)<input data-field="offset" type="number" step="1" inputmode="numeric" value="${Math.round(enemy.offsetMs / SECOND)}" ${frozen}></label>
      <div class="calibration-cell">
        <label>Gathering remaining<input data-field="remaining" class="duration-input" inputmode="numeric" placeholder="04:36" ${frozen}></label>
        <button class="btn" data-action="apply-remaining" type="button" ${!state.session.active || frozen ? 'disabled' : ''}>APPLY REMAINING</button>
      </div>
      <div class="row-actions">
        <button class="icon-btn" data-action="up" type="button" title="Move up" ${index === 0 || frozen ? 'disabled' : ''}>↑</button>
        <button class="icon-btn" data-action="down" type="button" title="Move down" ${index === state.enemies.length - 1 || frozen ? 'disabled' : ''}>↓</button>
        <button class="icon-btn delete" data-action="delete" type="button" title="Delete" ${frozen}>×</button>
      </div>
    </div>`;
  }

  function renderEditors() {
    $('friendlyRows').innerHTML = state.friendly.map(friendlyRow).join('') || '<div class="empty-state">No friendly leaders.</div>';
    $('enemyRows').innerHTML = state.enemies.map(enemyRow).join('') || '<div class="empty-state">No enemy rallies.</div>';
    $('enemyCount').value = state.enemies.length;
    $('gatheringDuration').value = formatDuration(state.config.gatheringSec);
  }

  function renderSettings() {
    const cut = state.config.strategy === 'cut';
    $('defendModeBtn').classList.toggle('active', !cut);
    $('cutModeBtn').classList.toggle('active', cut);
    $('defendSettings').hidden = cut;
    $('cutSettings').hidden = !cut;
    const safety = selectedSafetyGap();
    $('safetyGapPreset').value = SAFETY_PRESETS.includes(safety) ? String(safety) : 'custom';
    $('customSafetyWrap').hidden = SAFETY_PRESETS.includes(safety);
    $('customSafetyGap').value = safety;
    $('friendlyGap').value = state.config.friendlyGapSec;
    $('cutFriendlyGap').value = state.config.friendlyGapSec;
    $('cutEntryGap').value = state.config.cutEntryGapSec;
    $('preNextMargin').value = state.config.preNextMarginSec;
    document.querySelectorAll('#strategySettings input, #strategySettings select, .strategy-btn').forEach((element) => {
      element.disabled = Boolean(state.session.frozen);
    });
    const plan = state.session.active ? (state.session.frozen && state.session.frozenPlan ? state.session.frozenPlan : buildPlan(Date.now(), false)) : null;
    const windows = plan?.windows || (plan?.enemyChain ? findCutChainWindows(plan.enemyChain) : []);
    $('cutWindow').innerHTML = windows.length
      ? windows.map((windowItem) => `<option value="${escapeHtml(windowItem.key)}">After ${escapeHtml(windowItem.after.name)} / before ${escapeHtml(windowItem.before.name)} — ${Math.round(windowItem.gapMs / SECOND)}s</option>`).join('')
      : '<option value="">Need at least two enemy impacts</option>';
    if (windows.length) {
      if (!windows.some((item) => item.key === state.config.selectedWindowKey)) state.config.selectedWindowKey = windows[0].key;
      $('cutWindow').value = state.config.selectedWindowKey;
    }
  }

  function renderEnemy(plan) {
    if (!plan?.enemyChain?.length) {
      $('enemyChainText').textContent = 'Awaiting T0';
      $('enemyImpactList').className = 'impact-strip empty-state';
      $('enemyImpactList').textContent = 'Enemy impacts appear here.';
      return;
    }
    $('enemyChainText').textContent = plan.enemyChain.map((enemy) => enemy.name).join(' → ');
    $('enemyImpactList').className = 'impact-strip';
    $('enemyImpactList').innerHTML = plan.enemyChain.map((enemy) => `
      <article class="impact-card">
        <strong>${escapeHtml(enemy.name)}</strong>
        <span class="clock">${formatClock(enemy.impactMs)}</span>
        <span>March ${formatDuration(enemy.marchSec)} · Offset ${enemy.offsetMs >= 0 ? '+' : ''}${Math.round(enemy.offsetMs / SECOND)}s</span>
      </article>`).join('');
  }

  function statusFor(item, nowMs) {
    const launchedAt = Number(state.session.launched[item.id]);
    if (Number.isFinite(launchedAt)) {
      if (nowMs >= item.targetImpactMs) return { key: 'passed', label: 'IMPACTED', detail: `Launched ${formatClock(launchedAt)}` };
      return { key: 'launched', label: 'LAUNCHED', detail: `At ${formatClock(launchedAt)}` };
    }
    if (nowMs < item.launchMs) {
      const left = Math.ceil((item.launchMs - nowMs) / SECOND);
      return { key: 'wait', label: 'WAIT', detail: `Launch in ${formatDuration(left)}` };
    }
    if (nowMs >= item.targetImpactMs) {
      return { key: 'passed', label: 'TARGET PASSED', detail: `Passed ${formatDuration((nowMs - item.targetImpactMs) / SECOND)} ago` };
    }
    const late = Math.max(0, Math.floor((nowMs - item.launchMs) / SECOND));
    return { key: 'late', label: 'LAUNCH NOW', detail: late ? `Late ${late}s if launched now` : 'Ideal launch time is now' };
  }

  function renderExecution(plan, nowMs) {
    const orders = $('launchOrders');
    $('shiftNotice').hidden = true;
    $('windowWarning').hidden = true;
    if (!plan) {
      $('planSummary').textContent = 'No active plan';
      orders.className = 'launch-orders empty-state';
      orders.textContent = 'Capture T0 to calculate launch orders.';
      return;
    }
    if (plan.errors?.length) {
      $('planSummary').textContent = 'Setup invalid';
      orders.className = 'launch-orders empty-state';
      orders.textContent = plan.errors.join(' ');
      return;
    }
    const modeLabel = plan.strategy === 'cut' ? 'CUT CHAIN' : `DEFEND · +${plan.safetyGapSec}s safety`;
    $('planSummary').textContent = `${modeLabel} · ${plan.friendlyGapSec}s impact gap${state.session.frozen ? ' · FROZEN' : ''}`;
    if (plan.shiftMs > 0) {
      $('shiftNotice').hidden = false;
      $('shiftNotice').textContent = `AUTO-FEASIBLE CHAIN: shifted +${Math.round(plan.shiftMs / SECOND)}s because ${plan.shiftReason}`;
    }
    if (!plan.valid) {
      $('windowWarning').hidden = false;
      $('windowWarning').innerHTML = `<strong>WINDOW TOO SMALL</strong>${escapeHtml(plan.warning || 'The requested chain cannot fit safely.')}`;
    }
    const nextId = plan.execution.find((item) => !state.session.launched[item.id] && nowMs < item.targetImpactMs)?.id;
    orders.className = 'launch-orders';
    orders.innerHTML = plan.execution.map((item) => {
      const status = statusFor(item, nowMs);
      const cardClass = [status.key, item.id === nextId ? 'next' : ''].join(' ');
      return `<article class="launch-card ${cardClass}" data-order-id="${escapeHtml(item.id)}">
        <div class="launch-name">
          <strong>${escapeHtml(item.name)}</strong>
          <span>${escapeHtml(item.group || 'Counter Alliance')} · march ${formatDuration(item.marchSec)}</span>
        </div>
        <div class="launch-time">
          <strong>${formatClock(item.launchMs)}</strong>
          <span>${status.detail} · target ${formatClock(item.targetImpactMs)}</span>
        </div>
        <div class="launch-status">
          <span class="status-pill ${status.key}">${status.label}</span>
          <button class="mark-launched ${state.session.launched[item.id] ? 'undo' : ''}" data-launch-id="${escapeHtml(item.id)}" type="button">
            ${state.session.launched[item.id] ? 'UNDO' : 'LAUNCHED'}
          </button>
        </div>
      </article>`;
    }).join('');
  }

  function renderNext(plan, nowMs) {
    const box = $('nextAction');
    box.className = 'next-action idle';
    if (!plan) {
      $('nextLeader').textContent = 'WAITING FOR T0';
      $('nextCountdown').textContent = '--:--';
      $('nextMeta').textContent = 'Finish setup, then capture the enemy chain start.';
      return;
    }
    if (!plan.valid || plan.errors?.length) {
      box.className = 'next-action danger';
      $('nextLeader').textContent = plan.warning ? 'WINDOW TOO SMALL' : 'SETUP INVALID';
      $('nextCountdown').textContent = 'STOP';
      $('nextMeta').textContent = plan.warning || plan.errors.join(' ');
      return;
    }
    const next = plan.execution.find((item) => !state.session.launched[item.id] && nowMs < item.targetImpactMs);
    if (!next) {
      $('nextLeader').textContent = 'CHAIN COMPLETE';
      $('nextCountdown').textContent = '00:00';
      $('nextMeta').textContent = 'All target windows have passed or rallies were marked launched.';
      return;
    }
    const deltaSec = (next.launchMs - nowMs) / SECOND;
    if (deltaSec <= 0) {
      box.className = 'next-action danger';
      $('nextLeader').textContent = `${next.name} — LAUNCH NOW`;
      $('nextCountdown').textContent = `+${formatDuration(Math.floor(Math.abs(deltaSec)))}`;
      $('nextMeta').textContent = `Late ${Math.max(0, Math.floor(Math.abs(deltaSec)))}s if launched now · target ${formatClock(next.targetImpactMs)}`;
    } else {
      box.className = 'next-action';
      $('nextLeader').textContent = `${next.name} — LAUNCH IN`;
      $('nextCountdown').textContent = formatDuration(Math.ceil(deltaSec));
      $('nextMeta').textContent = `Exact launch ${formatClock(next.launchMs)} · target ${formatClock(next.targetImpactMs)}`;
    }
  }

  function positionPercent(timestamp, min, max) {
    if (max <= min) return 50;
    return 4 + ((timestamp - min) / (max - min)) * 92;
  }

  function marker(item, type, min, max) {
    return `<div class="marker ${type}" style="left:${positionPercent(item.impactMs ?? item.targetImpactMs, min, max)}%">
      <span class="marker-dot"></span><strong>${escapeHtml(item.name)}</strong><small>${formatClock(item.impactMs ?? item.targetImpactMs)}</small>
    </div>`;
  }

  function renderTimeline(plan) {
    if (!plan?.enemyChain?.length || !plan.schedule?.length) {
      $('timeline').className = 'timeline empty-state';
      $('timeline').textContent = 'Timeline activates with the war session.';
      $('timelineRange').textContent = '';
      return;
    }
    const times = [...plan.enemyChain.map((item) => item.impactMs), ...plan.schedule.map((item) => item.targetImpactMs)];
    const min = Math.min(...times) - SECOND;
    const max = Math.max(...times) + SECOND;
    const enemyEnd = plan.enemyChain[plan.enemyChain.length - 1].impactMs;
    const friendlyStart = Math.min(...plan.schedule.map((item) => item.targetImpactMs));
    const bandLeft = positionPercent(Math.min(enemyEnd, friendlyStart), min, max);
    const bandRight = positionPercent(Math.max(enemyEnd, friendlyStart), min, max);
    const bandLabel = plan.strategy === 'cut' ? 'SELECTED ENTRY' : `+${plan.safetyGapSec + Math.round(plan.shiftMs / SECOND)}s SAFETY`;
    $('timelineRange').textContent = `${formatClock(min)} → ${formatClock(max)}`;
    $('timeline').className = 'timeline';
    $('timeline').innerHTML = `
      <div class="track"><span class="track-title">ENEMY</span>${plan.enemyChain.map((item) => marker(item, 'enemy', min, max)).join('')}</div>
      <div class="track"><span class="track-title">COUNTER</span>
        <span class="safety-band" style="left:${bandLeft}%;width:${Math.max(1, bandRight - bandLeft)}%"></span>
        <span class="safety-label" style="left:${(bandLeft + bandRight) / 2}%">${bandLabel}</span>
        ${plan.schedule.map((item) => marker(item, 'friendly', min, max)).join('')}
      </div>`;
  }

  function renderSession(nowMs) {
    $('sessionDot').classList.toggle('live', state.session.active);
    $('sessionStatus').textContent = state.session.active ? (state.session.frozen ? 'LIVE · PLAN FROZEN' : 'LIVE WAR SESSION') : 'PRE-BATTLE SETUP';
    $('sessionClock').textContent = state.session.active
      ? `T0 ${formatClock(state.session.t0)} · elapsed ${formatDuration((nowMs - state.session.t0) / SECOND)}`
      : 'No active T0';
    $('frozenBanner').hidden = !state.session.frozen;
    $('freezeBtn').textContent = state.session.frozen ? 'UNFREEZE / RECALIBRATE' : 'FREEZE GO PLAN';
    $('startNowBtn').disabled = state.session.frozen;
  }

  function renderLive() {
    const nowMs = Date.now();
    const plan = activePlan(nowMs);
    renderSession(nowMs);
    renderEnemy(plan);
    renderExecution(plan, nowMs);
    renderNext(plan, nowMs);
    renderTimeline(plan);
  }

  function renderAll() {
    renderEditors();
    renderSettings();
    renderLive();
    $('goPlanSection').hidden = !state.session.generatedPlan;
    $('goPlanText').value = state.session.generatedPlan || '';
    const errors = validateState();
    showAlert(errors.length ? errors.join(' ') : '');
  }

  function setStrategy(strategy) {
    if (state.session.frozen) return;
    state.config.strategy = strategy;
    recalculatePlan();
  }

  function beginSession() {
    const errors = validateState();
    if (errors.length) { showAlert(errors.join(' ')); return; }
    const now = Date.now();
    state.enemies = state.enemies.map((enemy) => ({ ...enemy, offsetMs: 0 }));
    state.session = {
      ...defaultState().session,
      t0: now,
      active: true,
    };
    recalculatePlan();
    $('setupDetails').open = false;
    toast(`T0 captured ${formatClock(now)}`);
  }

  function loadDemo() {
    const now = Date.now();
    state.friendly = normalizeOrders([
      { id: 'demo-b1', name: 'B1', group: 'Counter Alliance', marchSec: 35, enabled: true },
      { id: 'demo-b2', name: 'B2', group: 'Counter Alliance', marchSec: 42, enabled: true },
      { id: 'demo-b3', name: 'B3', group: 'Counter Alliance', marchSec: 29, enabled: true },
    ]);
    state.enemies = normalizeOrders([
      { id: 'demo-e1', name: 'E1', marchSec: 43, offsetMs: 0, enabled: true },
      { id: 'demo-e2', name: 'E2', marchSec: 38, offsetMs: 0, enabled: true },
      { id: 'demo-e3', name: 'E3', marchSec: 51, offsetMs: 0, enabled: true },
    ]);
    state.config = { ...defaultState().config, gatheringSec: 300, strategy: 'defend', safetyGapSec: 6, friendlyGapSec: 1 };
    state.session = { ...defaultState().session, t0: now, active: true };
    recalculatePlan();
    $('setupDetails').open = false;
    toast('Demo loaded: expected execution B2 → B1 → B3');
  }

  function resetSession(keepT0 = false) {
    const t0 = keepT0 ? Date.now() : null;
    state.enemies = state.enemies.map((enemy) => ({ ...enemy, offsetMs: 0 }));
    state.session = { ...defaultState().session, t0, active: Boolean(t0) };
    if (t0) recalculatePlan();
    else { saveState(); renderAll(); }
  }

  function generatePlan() {
    const now = Date.now();
    const plan = activePlan(now);
    if (!plan || !plan.valid || plan.errors?.length) {
      showAlert(plan?.warning || plan?.errors?.join(' ') || 'Start a valid war session first.');
      return '';
    }
    const lines = ['COUNTER GO PLAN'];
    plan.execution.forEach((item) => {
      const seconds = Math.ceil((item.launchMs - now) / SECOND);
      const relative = seconds >= 0 ? `in ${seconds}s` : `LATE ${Math.abs(seconds)}s`;
      lines.push(`${item.name} — ${formatClock(item.launchMs)} — ${relative}`);
    });
    lines.push('', 'Targets:');
    [...plan.schedule].sort((a, b) => a.impactOrder - b.impactOrder).forEach((item) => {
      lines.push(`${item.name} → ${formatClock(item.targetImpactMs)}`);
    });
    if (plan.strategy === 'cut') {
      lines.push('', `Window: after ${plan.selectedWindow.after.name} / before ${plan.selectedWindow.before.name}`);
      lines.push(`Available: ${Math.round(plan.selectedWindow.gapMs / SECOND)}s`);
      lines.push(`Pre-next margin: ${plan.marginSec}s`);
      lines.push(`Remaining margin: ${Math.floor((plan.latestAllowed - Math.max(...plan.schedule.map((item) => item.targetImpactMs))) / SECOND)}s`);
    } else {
      lines.push('', `Enemy End: ${formatClock(plan.enemyEnd)}`);
      lines.push(`Safety: +${plan.safetyGapSec}s${plan.shiftMs ? ` · auto shift +${Math.round(plan.shiftMs / SECOND)}s` : ''}`);
    }
    lines.push(`Friendly Gap: ${plan.friendlyGapSec}s`);
    state.session.generatedPlan = lines.join('\n');
    saveState();
    $('goPlanSection').hidden = false;
    $('goPlanText').value = state.session.generatedPlan;
    toast('GO plan generated');
    return state.session.generatedPlan;
  }

  async function copyPlan() {
    const text = state.session.generatedPlan || generatePlan();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast('GO plan copied');
    } catch {
      const area = $('goPlanText');
      area.focus();
      area.select();
      try { document.execCommand('copy'); toast('GO plan selected/copied'); }
      catch { toast('Select the plan text and copy it manually'); }
    }
  }

  function toggleFreeze() {
    if (state.session.frozen) {
      state.session.frozen = false;
      state.session.frozenPlan = null;
      state.session.generatedPlan = '';
      recalculatePlan();
      toast('Plan unfrozen and recalculated');
      return;
    }
    const plan = buildPlan(Date.now(), false);
    if (!plan || !plan.valid || plan.errors?.length) {
      showAlert(plan?.warning || plan?.errors?.join(' ') || 'Start a valid session before freezing.');
      return;
    }
    state.session.frozenPlan = JSON.parse(JSON.stringify(plan));
    state.session.frozen = true;
    generatePlan();
    saveState();
    renderAll();
    toast('GO plan frozen');
  }

  function changeOrder(collectionName, id, direction) {
    const list = state[collectionName];
    const index = list.findIndex((item) => item.id === id);
    const next = index + direction;
    if (index < 0 || next < 0 || next >= list.length) return;
    [list[index], list[next]] = [list[next], list[index]];
    state[collectionName] = normalizeOrders(list);
    recalculatePlan();
  }

  function handleFriendlyChange(event) {
    if (state.session.frozen) return;
    const row = event.target.closest('[data-friendly-id]');
    if (!row) return;
    const leader = state.friendly.find((item) => item.id === row.dataset.friendlyId);
    if (!leader) return;
    const field = event.target.dataset.field;
    if (field === 'enabled') leader.enabled = event.target.checked;
    if (field === 'name') leader.name = event.target.value.trim() || leader.name;
    if (field === 'group') leader.group = event.target.value;
    if (field === 'march') {
      const seconds = parseDuration(event.target.value);
      if (seconds === null) { event.target.classList.add('invalid'); showAlert('Friendly march time must use MM:SS.'); return; }
      leader.marchSec = seconds;
    }
    recalculatePlan();
  }

  function handleEnemyChange(event) {
    if (state.session.frozen) return;
    const row = event.target.closest('[data-enemy-id]');
    if (!row) return;
    const enemy = state.enemies.find((item) => item.id === row.dataset.enemyId);
    if (!enemy) return;
    const field = event.target.dataset.field;
    if (field === 'remaining') return;
    if (field === 'enabled') enemy.enabled = event.target.checked;
    if (field === 'name') enemy.name = event.target.value.trim() || enemy.name;
    if (field === 'offset') {
      const offsetSec = Number(event.target.value);
      if (!Number.isFinite(offsetSec)) { showAlert('Start offset must be a number of seconds.'); return; }
      enemy.offsetMs = Math.round(offsetSec * SECOND);
    }
    if (field === 'march') {
      const seconds = parseDuration(event.target.value);
      if (seconds === null) { event.target.classList.add('invalid'); showAlert('Enemy march time must use MM:SS.'); return; }
      enemy.marchSec = seconds;
    }
    recalculatePlan();
  }

  function handleRowAction(event, collectionName) {
    const rowSelector = collectionName === 'friendly' ? '[data-friendly-id]' : '[data-enemy-id]';
    const row = event.target.closest(rowSelector);
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (!row || !action || state.session.frozen) return;
    const id = collectionName === 'friendly' ? row.dataset.friendlyId : row.dataset.enemyId;
    if (action === 'up' || action === 'down') changeOrder(collectionName, id, action === 'up' ? -1 : 1);
    if (action === 'delete') {
      state[collectionName] = normalizeOrders(state[collectionName].filter((item) => item.id !== id));
      recalculatePlan();
    }
    if (action === 'apply-remaining') {
      const enemy = state.enemies.find((item) => item.id === id);
      const input = row.querySelector('[data-field="remaining"]');
      const remainingSec = parseDuration(input.value);
      if (remainingSec === null) { showAlert('Gathering remaining must use MM:SS.'); input.classList.add('invalid'); return; }
      if (remainingSec > state.config.gatheringSec) {
        showAlert('Gathering remaining cannot be larger than the configured gathering duration.');
        input.classList.add('invalid');
        return;
      }
      const calibrated = computeEnemyStartFromRemaining(state.session.t0, Date.now(), state.config.gatheringSec, remainingSec);
      if (!calibrated) { showAlert('Calibration values conflict. Check gathering duration and remaining time.'); return; }
      enemy.offsetMs = calibrated.offsetMs;
      recalculatePlan();
      toast(`${enemy.name} offset calibrated to ${enemy.offsetMs >= 0 ? '+' : ''}${Math.round(enemy.offsetMs / SECOND)}s`);
    }
  }

  function setEnemyCount() {
    if (state.session.frozen) return;
    const count = Math.max(1, Math.min(30, Math.round(Number($('enemyCount').value) || 0)));
    while (state.enemies.length < count) {
      const number = state.enemies.length + 1;
      state.enemies.push({ id: uid('enemy'), name: `Enemy ${number}`, marchSec: 0, offsetMs: 0, enabled: true, order: number - 1 });
    }
    if (state.enemies.length > count) state.enemies = state.enemies.slice(0, count);
    state.enemies = normalizeOrders(state.enemies);
    recalculatePlan();
  }

  function bindEvents() {
    $('startNowBtn').addEventListener('click', beginSession);
    $('demoBtn').addEventListener('click', loadDemo);
    $('newSessionBtn').addEventListener('click', () => { resetSession(false); toast('New session ready; libraries preserved'); });
    $('resetT0Btn').addEventListener('click', () => { resetSession(true); toast(`T0 reset ${formatClock(state.session.t0)}`); });
    $('resetCalibrationBtn').addEventListener('click', () => {
      if (state.session.frozen) return;
      state.enemies = state.enemies.map((enemy) => ({ ...enemy, offsetMs: 0 }));
      recalculatePlan();
      toast('Enemy calibration reset');
    });
    $('generateBtn').addEventListener('click', generatePlan);
    $('freezeBtn').addEventListener('click', toggleFreeze);
    $('copyBtn').addEventListener('click', copyPlan);
    $('copyPlanSecondary').addEventListener('click', copyPlan);
    $('editSetupBtn').addEventListener('click', () => { $('setupDetails').open = true; $('setupDetails').scrollIntoView({ behavior: 'smooth' }); });
    document.querySelectorAll('[data-strategy]').forEach((button) => button.addEventListener('click', () => setStrategy(button.dataset.strategy)));

    $('addFriendlyBtn').addEventListener('click', () => {
      if (state.session.frozen) return;
      state.friendly.push({ id: uid('friendly'), name: `Leader ${state.friendly.length + 1}`, group: 'Counter Alliance', marchSec: 0, enabled: true, order: state.friendly.length });
      recalculatePlan();
    });
    $('addEnemyBtn').addEventListener('click', () => {
      if (state.session.frozen) return;
      state.enemies.push({ id: uid('enemy'), name: `Enemy ${state.enemies.length + 1}`, marchSec: 0, offsetMs: 0, enabled: true, order: state.enemies.length });
      recalculatePlan();
    });
    $('setEnemyCountBtn').addEventListener('click', setEnemyCount);
    $('friendlyRows').addEventListener('change', handleFriendlyChange);
    $('enemyRows').addEventListener('change', handleEnemyChange);
    $('friendlyRows').addEventListener('click', (event) => handleRowAction(event, 'friendly'));
    $('enemyRows').addEventListener('click', (event) => handleRowAction(event, 'enemies'));
    $('launchOrders').addEventListener('click', (event) => {
      const button = event.target.closest('[data-launch-id]');
      if (!button) return;
      const id = button.dataset.launchId;
      if (state.session.launched[id]) delete state.session.launched[id];
      else state.session.launched[id] = Date.now();
      saveState();
      renderLive();
    });

    $('gatheringDuration').addEventListener('change', (event) => {
      if (state.session.frozen) return;
      const seconds = parseDuration(event.target.value);
      if (seconds === null || seconds <= 0) { event.target.classList.add('invalid'); showAlert('Gathering duration must use MM:SS and be greater than zero.'); return; }
      state.config.gatheringSec = seconds;
      recalculatePlan();
    });
    $('safetyGapPreset').addEventListener('change', (event) => {
      if (event.target.value === 'custom') {
        $('customSafetyWrap').hidden = false;
        $('customSafetyGap').focus();
        return;
      }
      state.config.safetyGapSec = Number(event.target.value);
      recalculatePlan();
    });
    $('customSafetyGap').addEventListener('change', (event) => { state.config.safetyGapSec = Math.max(0, Math.round(Number(event.target.value) || 0)); recalculatePlan(); });
    $('friendlyGap').addEventListener('change', (event) => { state.config.friendlyGapSec = Math.max(0, Math.round(Number(event.target.value) || 0)); recalculatePlan(); });
    $('cutFriendlyGap').addEventListener('change', (event) => { state.config.friendlyGapSec = Math.max(0, Math.round(Number(event.target.value) || 0)); recalculatePlan(); });
    $('cutEntryGap').addEventListener('change', (event) => { state.config.cutEntryGapSec = Math.max(0, Math.round(Number(event.target.value) || 0)); recalculatePlan(); });
    $('preNextMargin').addEventListener('change', (event) => { state.config.preNextMarginSec = Math.max(0, Math.round(Number(event.target.value) || 0)); recalculatePlan(); });
    $('cutWindow').addEventListener('change', (event) => { state.config.selectedWindowKey = event.target.value; recalculatePlan(); });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) renderLive(); });
  }

  function init() {
    bindEvents();
    const qa = runDeterministicTests();
    $('qaBadge').textContent = qa.passed ? `DEMO QA PASS · ${qa.assertions}` : 'DEMO QA FAIL';
    $('qaBadge').className = `qa-badge ${qa.passed ? 'pass' : 'fail'}`;
    if (!qa.passed) showAlert(`Calculation self-test failed: ${qa.failures.join(', ')}`);
    renderAll();
    setInterval(renderLive, 250);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
