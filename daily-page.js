(() => {
  'use strict';

  // Displays stored simulation reports and links to the current UTC challenge.
  // The report date can point to an archive while the Play link follows today.
  const strategyLabels = new Map([
    ['corner', ['strategy.corner', 'Corner and snake']],
    ['greedy', ['strategy.greedy', 'Greedy search']],
    ['minimax', ['strategy.minimax', 'Minimax']],
    ['expectimax', ['strategy.expectimax', 'Expectimax']],
    ['monte-carlo', ['strategy.monteCarlo', 'Monte Carlo']],
  ]);
  const messages = {
    loading: ['daily.loading', 'Loading the Daily Challenge…'],
    pending: ['daily.pending', 'Today’s simulations are pending. The results will appear here when they’re ready.'],
    unavailable: ['daily.unavailable', 'No saved simulation results are available for this date.'],
    error: ['daily.error', 'The Daily Challenge could not be loaded.'],
    file: ['daily.file', 'Start the Sumshift server and open its web address to play the Daily Challenge.'],
  };
  const t = (key, english, values) => globalThis.SumshiftI18n.t(key, values, english);
  const number = value => globalThis.SumshiftI18n.number(value);
  const validDate = value => globalThis.SumshiftDaily.seedForDate(value) !== null;

  const start = document.getElementById('daily-start');
  const play = document.getElementById('daily-play');
  const today = document.getElementById('daily-today');
  const dateSelect = document.getElementById('daily-date');
  const status = document.getElementById('daily-status');
  const retry = document.getElementById('daily-retry');
  const results = document.getElementById('daily-data');
  const averages = document.getElementById('daily-averages');
  const detailsList = document.getElementById('daily-runs');

  // A null selection follows the server's current date at the next UTC rollover.
  // An explicit date keeps the same archived report selected when today changes.
  const dateParam = new URLSearchParams(location.search).get('date');
  let selectedDate = validDate(dateParam) ? dateParam : null;
  let data = null;
  let phase = 'loading';
  let refreshTimer;
  let requestNumber = 0;
  let renderedDate = null;

  function element(tag, content) {
    const node = document.createElement(tag);
    node.textContent = content;
    return node;
  }

  function rowLabel(text, scope = 'row') {
    const cell = element('th', text);
    cell.scope = scope;
    return cell;
  }

  function renderDates() {
    if (!data) return;

    play.href = 'index.html?daily=' + data.today;
    today.dateTime = data.today;
    today.textContent = t('daily.todayDate', 'Today · {date} UTC', { date: data.today });

    const dates = [...new Set([data.today, ...data.dates, data.date])];
    const options = dates.map(date => {
      const option = element('option', date === data.today
        ? t('daily.todayOption', 'Today · {date}', { date }) : date);
      option.value = date;
      return option;
    });
    dateSelect.replaceChildren(...options);
    dateSelect.value = selectedDate ?? data.today;
  }

  // Each algorithm gets a disclosure and a named scroll region. On narrow screens
  // the table can scroll horizontally without widening the rest of the page.
  function runTable(algorithm, name, open) {
    const details = document.createElement('details');
    details.dataset.algorithm = algorithm.id;
    details.open = open;
    const scroll = document.createElement('div');
    scroll.className = 'daily-table-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', t('daily.runCaption', 'Game results for {algorithm}', { algorithm: name }));
    const table = document.createElement('table');
    table.className = 'daily-table';
    const header = table.createTHead().insertRow();
    header.append(
      rowLabel(t('daily.seed', 'Seed'), 'col'),
      rowLabel(t('daily.score', 'Score'), 'col'),
      rowLabel(t('daily.moves', 'Moves'), 'col'),
      rowLabel(t('daily.largestTile', 'Largest tile'), 'col'),
    );

    const body = table.createTBody();
    for (const run of algorithm.runs) {
      const row = body.insertRow();
      const seed = rowLabel(String(run.seed));
      if (run.seed === data.seed) {
        const label = element('span', t('daily.challengeSeed', 'Challenge seed'));
        label.className = 'daily-challenge-seed';
        seed.append(label);
      }
      row.append(seed, element('td', number(run.score)), element('td', number(run.moves)),
        element('td', number(run.largestTile)));
    }
    scroll.append(table);
    details.append(element('summary', name), scroll);
    return details;
  }

  // Retain expanded rows while the same report is refreshed or translated.
  function renderResults() {
    const openAlgorithms = new Set(data.date === renderedDate
      ? [...detailsList.querySelectorAll('details[open]')].map(details => details.dataset.algorithm)
      : [data.algorithms[0].id]);
    const summaryRows = [];
    const runDetails = [];
    for (const algorithm of data.algorithms) {
      const name = t(...strategyLabels.get(algorithm.id));
      const row = document.createElement('tr');
      row.append(rowLabel(name), element('td', number(algorithm.averageScore)));
      summaryRows.push(row);
      runDetails.push(runTable(algorithm, name, openAlgorithms.has(algorithm.id)));
    }
    averages.replaceChildren(...summaryRows);
    detailsList.replaceChildren(...runDetails);
    renderedDate = data.date;
  }

  function render() {
    start.hidden = !data;
    dateSelect.disabled = !data;
    renderDates();

    const ready = phase === 'ready';
    const notice = ready ? '' : t(...messages[phase]);
    if (status.textContent !== notice) status.textContent = notice;
    status.hidden = ready;
    retry.hidden = phase !== 'error';
    results.hidden = !ready;
    if (ready) renderResults();
  }

  function validResults(payload) {
    return Array.isArray(payload.algorithms) && payload.algorithms.length === strategyLabels.size &&
      payload.algorithms.every(algorithm => strategyLabels.has(algorithm.id) &&
        Array.isArray(algorithm.runs) && typeof algorithm.averageScore === 'number');
  }

  // Poll only while today's report is pending. Otherwise wake just after the
  // next UTC boundary to update the play date and archive choices.
  function scheduleRefresh() {
    const nextMidnight = Date.parse(data.today + 'T00:00:00Z') + 86400000;
    const untilNextDay = Math.max(5000, nextMidnight - Date.now() + 250);
    const pendingToday = phase === 'pending' && data.date === data.today;
    refreshTimer = setTimeout(() => void loadResults(true), pendingToday ? 5000 : untilNextDay);
  }

  // Selection changes and scheduled refreshes can overlap. Only the newest
  // request may replace the report, set the status, or arm another refresh.
  async function loadResults(refresh = false) {
    clearTimeout(refreshTimer);
    const currentRequest = ++requestNumber;
    const date = selectedDate;
    if (!refresh) {
      phase = 'loading';
      render();
    }

    const timeout = new AbortController();
    const deadline = setTimeout(() => timeout.abort(), 10000);
    try {
      const endpoint = date ? '/api/daily?date=' + encodeURIComponent(date) : '/api/daily';
      const response = await fetch(endpoint, { cache: 'no-store', signal: timeout.signal });
      if (!response.ok) throw new Error('Daily Challenge request failed.');
      const payload = await response.json();
      if (currentRequest !== requestNumber) return;
      if (!validDate(payload.today) || !validDate(payload.date) || !Array.isArray(payload.dates) ||
          !['ready', 'pending', 'unavailable'].includes(payload.status) ||
          (payload.status === 'ready' && !validResults(payload))) {
        throw new Error('Invalid Daily Challenge response.');
      }

      data = payload;
      phase = data.status;
      render();
      scheduleRefresh();
    } catch {
      if (currentRequest !== requestNumber) return;
      phase = 'error';
      render();
    } finally {
      clearTimeout(deadline);
    }
  }

  dateSelect.addEventListener('change', () => {
    selectedDate = dateSelect.value === data.today ? null : dateSelect.value;
    const url = new URL(location.href);
    if (selectedDate) url.searchParams.set('date', selectedDate);
    else url.searchParams.delete('date');
    history.replaceState(null, '', url);
    void loadResults();
  });
  retry.addEventListener('click', () => void loadResults());
  window.addEventListener('sumshift:language', render);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && data && new Date().toISOString().slice(0, 10) > data.today) {
      void loadResults(true);
    }
  });

  if (location.protocol === 'file:') {
    phase = 'file';
    render();
  } else {
    void loadResults();
  }
})();
