import { $, $$, esc, time, badge, api, act, toast, connectWs, authScreen, header, makeMap, emoji, captainModal, animateMarker, makeRoute, fitMapToPoints, serialNo, renderInstallBanner, getNotificationsController } from './shared.js?v=panther2026v36';

export const ORDER_PROGRESS_STEPS = [
  { key: 'searching', label: 'بحث' },
  { key: 'offered', label: 'عرض' },
  { key: 'accepted', label: 'قبول' },
  { key: 'picked_up', label: 'استلام' },
  { key: 'delivered', label: 'تسليم' },
];

export function getOrderProgressState(status) {
  switch (status) {
    case 'searching':
      return { stepIndex: 0, fillStep: 0, allDone: false };
    case 'offered':
      return { stepIndex: 1, fillStep: 1, allDone: false };
    case 'accepted':
      return { stepIndex: 2, fillStep: 2, allDone: false };
    case 'picked_up':
      return { stepIndex: 3, fillStep: 3, allDone: false };
    case 'arrived':
      return { stepIndex: 4, fillStep: 4, allDone: false };
    case 'delivered':
      return { stepIndex: 4, fillStep: 4, allDone: true };
    default:
      return { stepIndex: 0, fillStep: 0, allDone: false };
  }
}

export function buildOrderTrackerHtml(status) {
  const st = getOrderProgressState(status);
  const stepsHtml = ORDER_PROGRESS_STEPS.map((step, idx) => {
    const isDone = st.allDone || idx < st.stepIndex;
    const isCurrent = !st.allDone && idx === st.stepIndex;
    const cls = isDone ? 'is-done' : isCurrent ? 'is-current' : '';
    const dotTxt = isDone ? '✓' : String(idx + 1);
    return `
      <li class="mt-tracker-step ${cls}" data-step-key="${step.key}"${isCurrent ? ' aria-current="step"' : ''}>
        <span class="mt-tracker-dot" aria-hidden="true">${dotTxt}</span>
        <span class="mt-tracker-label">${step.label}</span>
      </li>`;
  }).join('');

  return `
    <ol class="mt-order-tracker" data-step="${st.fillStep}" aria-label="تقدم الطلب">
      <li class="mt-tracker-track" aria-hidden="true"><span class="mt-tracker-fill"></span></li>
      ${stepsHtml}
    </ol>`;
}

function buildSkeletonRows(colspan, count = 2) {
  const card = `
    <tr>
      <td colspan="${colspan}" class="merchant-orders-empty">
        <div class="mt-skeleton-card" aria-hidden="true">
          <div class="mt-skeleton-row">
            <span class="mt-skel-bar mt-skel-w-sm"></span>
            <span class="mt-skel-bar mt-skel-w-pill"></span>
          </div>
          <span class="mt-skel-bar mt-skel-w-full"></span>
          <span class="mt-skel-bar mt-skel-w-lg"></span>
          <div class="mt-skeleton-row">
            <span class="mt-skel-bar mt-skel-w-md"></span>
            <span class="mt-skel-bar mt-skel-w-pill"></span>
          </div>
        </div>
      </td>
    </tr>`;
  return Array.from({ length: count }, () => card).join('');
}

function buildEmptyStateHtml(colspan, title, subtitle, kind = 'live') {
  const iconSvg = kind === 'live'
    ? '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h.01"/><path d="M8.5 16.4a5 5 0 0 1 7 0"/><path d="M5 12.8a10 10 0 0 1 14 0"/><path d="M2 9.2a14 14 0 0 1 20 0"/></svg>'
    : '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>';

  return `
    <tr>
      <td colspan="${colspan}" class="merchant-orders-empty">
        <div class="mt-empty-state">
          <span class="mt-empty-icon">${iconSvg}</span>
          <p class="mt-empty-title">${esc(title)}</p>
          <p class="mt-empty-sub">${esc(subtitle)}</p>
        </div>
      </td>
    </tr>`;
}

if (typeof document !== 'undefined') authScreen('merchant', (user) => {
  header(user.business_name || user.name || 'المنشأة', user);
  document.querySelector('.panther-header .hdr-user-chip')?.remove();
  document.querySelector('.panther-header [data-install-app]')?.remove();
  const hdrActions = document.querySelector('.panther-header .hdr-right-actions');
  hdrActions?.removeAttribute('style');
  const supportHdrBtn = document.createElement('button');
  supportHdrBtn.type = 'button';
  supportHdrBtn.id = 'merchantSupportBtn';
  supportHdrBtn.className = 'sec sm merchant-support-btn';
  supportHdrBtn.disabled = true;
  supportHdrBtn.setAttribute('aria-label', 'الدعم غير متوفر حالياً');
  supportHdrBtn.title = 'الدعم غير متوفر حالياً';
  supportHdrBtn.innerHTML = '<span aria-hidden="true">📞</span><span>الدعم</span>';
  const notifBellEl = document.getElementById('notifBellBtn');
  if (hdrActions) {
    if (notifBellEl) notifBellEl.after(supportHdrBtn);
    else hdrActions.prepend(supportHdrBtn);
  }
  const app = $('#app'); app.classList.remove('hide');
  app.innerHTML = `
  ${renderInstallBanner('merchant')}
  <div class="tabs">
    <button type="button" data-tab="order" class="active" aria-selected="true">🛵 طلب كابتن</button>
    <button type="button" data-tab="live" id="liveTabBtn" aria-selected="false">📡 الطلبات الحية</button>
    <button type="button" data-tab="my" aria-selected="false">📦 طلباتي</button>
  </div>
  <section id="orderSection" class="tab-section mt-tab-entering">
    <div class="hero" id="hero">
      <button type="button" class="hero-btn" id="heroBtn">🛵 اطلب كابتن</button>
    </div>
    <div class="card dispatch-form-card hide" id="formCard">
      <form id="of">
        <input name="customer_address" id="addrInput" placeholder="اكتب عنوان التوصيل هنا..." required minlength="2" maxlength="250" autocomplete="off">
        <button class="big" id="go">🛵 اطلب كابتن</button>
      </form>
    </div>
    <div class="card merchant-summary-card is-loading" id="merchantOrderSummary">
      <div class="merchant-summary-row">
        <div class="merchant-summary-status">
          <span class="merchant-status-dot" id="merchSummaryDot" aria-hidden="true"></span>
          <span id="merchStatusTxt">جاري تحميل الطلبات...</span>
        </div>
        <div class="merchant-summary-today">
          <span class="mut">طلبات اليوم</span>
          <b id="merchTodayCount">—</b>
        </div>
      </div>
    </div>
  </section>
  <section id="liveSection" class="tab-section hide">
    <div class="live-split-grid">
      <div class="card live-orders-panel">
        <h3>📡 الطلبات الحية</h3>
        <div class="tablewrap"><table><thead><tr><th>الرقم التسلسلي</th><th>عنوان التوصيل</th><th>الحالة</th><th>الكابتن</th><th></th></tr></thead><tbody id="liveRows" class="mt-stagger-host"></tbody></table></div>
      </div>
      <div class="card live-map-panel">
        <h3>🗺️ التتبع المباشر</h3>
        <div id="trkinfo" class="mut">اختر طلباً نشطاً لتتبعه على الخريطة</div>
        <div id="tmap" class="map"></div>
      </div>
    </div>
  </section>
  <section id="mySection" class="tab-section hide">
    <div class="card">
      <h3>📦 سجل طلباتي</h3>
      <div class="tablewrap">
        <table>
          <thead>
            <tr><th>الرقم التسلسلي</th><th>عنوان التوصيل</th><th>الحالة</th><th>الكابتن</th><th>وقت الطلب</th><th>وقت الإغلاق</th><th></th></tr>
          </thead>
          <tbody id="rows" class="mt-stagger-host"></tbody>
        </table>
      </div>
    </div>
  </section>
  `;

  const orders = new Map();
  let selected = null, capMarker = null, destMarkers = [];
  let routeLayer = null, lastRouteTime = 0, routeSeq = 0;
  let isInitialLoading = true;
  let hasLoadedOnce = false;
  let staggerOnceOnNextLoad = true;
  const seenOrderIds = new Set();
  const enteringOrderIds = new Set();

  const triggerTabEntrance = (sectionEl, tbodyEl) => {
    if (sectionEl) {
      sectionEl.classList.remove('mt-tab-entering');
      void sectionEl.offsetWidth;
      sectionEl.classList.add('mt-tab-entering');
    }
    if (tbodyEl) {
      tbodyEl.classList.remove('is-staggering');
      void tbodyEl.offsetWidth;
      tbodyEl.classList.add('is-staggering');
    }
  };

  const homeCenter = user.lat != null && user.lng != null ? [user.lat, user.lng] : undefined;
  const tm = makeMap('tmap', homeCenter, 14);
  if (homeCenter) L.marker(homeCenter, { icon: emoji('🏪') }).addTo(tm).bindTooltip(`🏪 ${esc(user.business_name || user.name || 'المنشأة')}`);

  function switchTab(tab) {
    $$('.tabs button').forEach((btn) => {
      const on = btn.dataset.tab === tab;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('#orderSection').classList.toggle('hide', tab !== 'order');
    $('#liveSection').classList.toggle('hide', tab !== 'live');
    $('#mySection').classList.toggle('hide', tab !== 'my');
    if (tab === 'order') {
      if (!$('#addrInput').value.trim()) {
        $('#formCard').classList.add('hide');
        $('#hero').classList.remove('hide');
      }
      triggerTabEntrance($('#orderSection'));
    }
    if (tab === 'live') {
      triggerTabEntrance($('#liveSection'), $('#liveRows'));
      setTimeout(() => {
        tm.invalidateSize();
        if (selected && orders.has(selected)) track(orders.get(selected));
      }, 60);
    }
    if (tab === 'my') {
      triggerTabEntrance($('#mySection'), $('#rows'));
    }
  }

  $('.tabs').onclick = (e) => {
    const btn = e.target.closest('[data-tab]');
    if (btn) switchTab(btn.dataset.tab);
  };

  $('#heroBtn').onclick = () => {
    const fc = $('#formCard');
    const inp = $('#addrInput');
    if (!fc.classList.contains('hide') && inp.value.trim().length >= 2) {
      $('#of').requestSubmit();
      return;
    }
    $('#hero').classList.add('hide');
    fc.classList.remove('hide');
    setTimeout(() => inp.focus(), 40);
  };

  $('#of').onsubmit = async (e) => {
    e.preventDefault();
    const customer_address = $('#addrInput').value.trim();
    if (!customer_address) return;
    const btn = $('#go'); btn.disabled = true;
    const o = await act(() => api('/merchant/orders', 'POST', { customer_address }), 'تم إرسال الطلب، جاري البحث عن كابتن');
    btn.disabled = false;
    if (o) {
      e.target.reset();
      $('#formCard').classList.add('hide');
      $('#hero').classList.remove('hide');
      upsert(o);
      switchTab('live');
      select(o.id);
    }
  };

  const LIVE = ['searching', 'offered', 'accepted', 'picked_up', 'arrived'];
  function upsert(o) {
    const prev = orders.get(o.id);
    if (prev?.status_text && ['searching', 'offered'].includes(o.status) && !o.captain) {
      o.status_text = o.status_text || prev.status_text;
    }
    if (hasLoadedOnce && !seenOrderIds.has(o.id)) {
      enteringOrderIds.add(o.id);
      seenOrderIds.add(o.id);
      setTimeout(() => enteringOrderIds.delete(o.id), 450);
    } else {
      seenOrderIds.add(o.id);
    }
    orders.set(o.id, o);
    render();
    if (selected === o.id) track(o);
  }
  const capLink = (o) => o.captain
    ? `<a href="#" data-cap="${esc(o.id)}">🛵 ${esc(o.captain.name)} • 📞</a>`
    : `<span class="mut">${o.status_text ? `🔄 ${esc(o.status_text)}` : '— جاري التعيين —'}</span>`;

  const buildOrderStatusRightHtml = (o, isLiveTab) => `
    ${badge(o.status)}
    ${isLiveTab && o.delay_until && o.delay_until > Date.now()
      ? `<div class="mut">⏱️ مؤجل (${esc(Math.max(1, Math.ceil((o.delay_until - Date.now()) / 60000)))} د)</div>`
      : isLiveTab && o.eta_minutes
        ? `<div class="mut">وصول خلال ~${esc(Number(o.eta_minutes) || 0)} د</div>`
        : ''}`;

  const buildOrderActionsHtml = (o, isLiveTab) => `
    ${isLiveTab
      ? `<button type="button" class="ghost sm" data-sel="${esc(o.id)}">🗺️ تتبع حي</button>`
      : LIVE.includes(o.status)
        ? `<button type="button" class="ghost sm" data-sel="${esc(o.id)}">🗺️ تتبع</button>`
        : ''}
    ${['searching', 'offered'].includes(o.status) ? `<button type="button" class="bad sm" data-cancel="${esc(o.id)}">✕ إلغاء</button>` : ''}`;

  function renderOrderCardHtml(o, isLiveTab) {
    const isSelected = isLiveTab && selected === o.id;
    const isEntering = enteringOrderIds.has(o.id);
    const tracker = isLiveTab ? buildOrderTrackerHtml(o.status) : '';
    return `
      <tr class="merchant-order-card${isSelected ? ' is-selected-row' : ''}${isEntering ? ' is-entering' : ''}" data-order-id="${esc(o.id)}">
        <td colspan="${isLiveTab ? 5 : 7}" class="merchant-order-card-cell">
          <div class="merchant-order-card-head">
            <div class="merchant-order-serial" dir="ltr"><b>${serialNo(o)}</b></div>
            <div class="merchant-order-status">${buildOrderStatusRightHtml(o, isLiveTab)}</div>
          </div>
          ${tracker}
          <div class="merchant-order-addr">📍 ${esc(o.customer_address || '—')}</div>
          ${!isLiveTab ? `<div class="merchant-order-times mut">الطلب: ${time(o.created_at)}${o.closed_at ? ` • الإغلاق: ${time(o.closed_at)}` : ''}</div>` : ''}
          <div class="merchant-order-meta">
            <div class="merchant-order-cap">${capLink(o)}</div>
            <div class="merchant-order-inline-actions">${buildOrderActionsHtml(o, isLiveTab)}</div>
          </div>
          ${o.status === 'accepted' ? `<button type="button" class="bad merchant-cancel-order-btn" data-cancel-accepted="${esc(o.id)}">إلغاء الطلب</button>` : ''}
        </td>
      </tr>`;
  }

  function updateOrderCardInPlace(tr, o, isLiveTab) {
    tr.classList.toggle('is-selected-row', isLiveTab && selected === o.id);
    if (enteringOrderIds.has(o.id)) tr.classList.add('is-entering');

    const statusBox = tr.querySelector('.merchant-order-status');
    const nextStatusHtml = buildOrderStatusRightHtml(o, isLiveTab);
    if (statusBox && statusBox.dataset.prevStatusHtml !== nextStatusHtml) {
      statusBox.innerHTML = nextStatusHtml;
      statusBox.dataset.prevStatusHtml = nextStatusHtml;
    }

    if (isLiveTab) {
      const trackerEl = tr.querySelector('.mt-order-tracker');
      if (trackerEl) {
        const st = getOrderProgressState(o.status);
        trackerEl.dataset.step = String(st.fillStep);
        const stepEls = trackerEl.querySelectorAll('.mt-tracker-step');
        stepEls.forEach((stepEl, idx) => {
          const isDone = st.allDone || idx < st.stepIndex;
          const isCurrent = !st.allDone && idx === st.stepIndex;
          stepEl.classList.toggle('is-done', isDone);
          stepEl.classList.toggle('is-current', isCurrent);
          if (isCurrent) stepEl.setAttribute('aria-current', 'step');
          else stepEl.removeAttribute('aria-current');
          const dot = stepEl.querySelector('.mt-tracker-dot');
          if (dot) dot.textContent = isDone ? '✓' : String(idx + 1);
        });
      }
    }

    const capBox = tr.querySelector('.merchant-order-cap');
    const nextCapHtml = capLink(o);
    if (capBox && capBox.dataset.prevCapHtml !== nextCapHtml) {
      capBox.innerHTML = nextCapHtml;
      capBox.dataset.prevCapHtml = nextCapHtml;
    }

    if (!isLiveTab) {
      const timesBox = tr.querySelector('.merchant-order-times');
      const nextTimesHtml = `الطلب: ${time(o.created_at)}${o.closed_at ? ` • الإغلاق: ${time(o.closed_at)}` : ''}`;
      if (timesBox && timesBox.dataset.prevTimesHtml !== nextTimesHtml) {
        timesBox.innerHTML = nextTimesHtml;
        timesBox.dataset.prevTimesHtml = nextTimesHtml;
      }
    }

    const actsBox = tr.querySelector('.merchant-order-inline-actions');
    const nextActsHtml = buildOrderActionsHtml(o, isLiveTab);
    if (actsBox && actsBox.dataset.prevActsHtml !== nextActsHtml) {
      actsBox.innerHTML = nextActsHtml;
      actsBox.dataset.prevActsHtml = nextActsHtml;
    }

    const cell = tr.querySelector('.merchant-order-card-cell');
    const cancelAcceptedBtn = cell?.querySelector('[data-cancel-accepted]');
    if (o.status === 'accepted') {
      if (!cancelAcceptedBtn && cell) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'bad merchant-cancel-order-btn';
        b.dataset.cancelAccepted = String(o.id);
        b.textContent = 'إلغاء الطلب';
        cell.appendChild(b);
      }
    } else if (cancelAcceptedBtn) {
      cancelAcceptedBtn.remove();
    }
  }

  function reconcileOrderList(tbody, items, isLiveTab, emptyTitle, emptySub, emptyKind) {
    if (!tbody) return;
    tbody.setAttribute('aria-busy', isInitialLoading ? 'true' : 'false');
    if (isInitialLoading) {
      tbody.classList.remove('is-staggering');
      tbody.innerHTML = buildSkeletonRows(isLiveTab ? 5 : 7, 2);
      return;
    }
    if (!items.length) {
      tbody.classList.remove('is-staggering');
      tbody.innerHTML = buildEmptyStateHtml(isLiveTab ? 5 : 7, emptyTitle, emptySub, emptyKind);
      return;
    }

    const existingCards = [...tbody.querySelectorAll(':scope > tr.merchant-order-card')];
    const canReconcileInPlace = existingCards.length === items.length
      && existingCards.every((el, idx) => Number(el.dataset.orderId) === Number(items[idx].id));

    if (canReconcileInPlace) {
      for (let i = 0; i < items.length; i += 1) {
        updateOrderCardInPlace(existingCards[i], items[i], isLiveTab);
      }
      return;
    }

    tbody.innerHTML = items.map((o) => renderOrderCardHtml(o, isLiveTab)).join('');
    if (staggerOnceOnNextLoad) {
      tbody.classList.remove('is-staggering');
      void tbody.offsetWidth;
      tbody.classList.add('is-staggering');
    }
  }

  function render() {
    const list = [...orders.values()].sort((a, b) => b.id - a.id);
    const liveList = list.filter((o) => LIVE.includes(o.status));
    const liveBtn = $('#liveTabBtn');
    if (liveBtn) liveBtn.textContent = liveList.length ? `📡 الطلبات الحية (${liveList.length})` : '📡 الطلبات الحية';

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const todayCount = list.filter((o) => Number(o.created_at) >= todayMs).length;
    const summaryCard = $('#merchantOrderSummary');
    const statusTxt = $('#merchStatusTxt');
    const todayCountEl = $('#merchTodayCount');
    const statusDot = $('#merchSummaryDot');
    if (summaryCard && statusTxt && todayCountEl) {
      summaryCard.classList.toggle('is-loading', isInitialLoading);
      if (isInitialLoading) {
        todayCountEl.textContent = '—';
        statusTxt.textContent = 'جاري تحميل الطلبات...';
        statusDot?.classList.remove('is-live');
      } else {
        todayCountEl.textContent = String(todayCount);
        if (liveList.length === 0) {
          statusTxt.textContent = 'لا توجد طلبات نشطة الآن';
          statusDot?.classList.remove('is-live');
        } else {
          statusTxt.textContent = `يوجد ${liveList.length} طلب نشط حالياً`;
          statusDot?.classList.add('is-live');
        }
      }
    }

    reconcileOrderList(
      $('#liveRows'),
      liveList,
      true,
      'لا توجد طلبات حية حالياً',
      'عند إنشاء طلب جديد سيظهر هنا مع شريط تتبع مباشر.',
      'live'
    );
    reconcileOrderList(
      $('#rows'),
      list,
      false,
      'لا توجد طلبات سابقة',
      'ستظهر جميع الطلبات المكتملة والملغاة هنا تلقائياً.',
      'history'
    );
    if (!isInitialLoading) staggerOnceOnNextLoad = false;
  }

  const CANCEL_ACCEPTED_REASONS = [
    { code: 'unavailable', label: 'المنتج غير متوفر' },
    { code: 'customer_cancelled', label: 'الزبون ألغى الطلب' },
    { code: 'order_error', label: 'خطأ في الطلب' },
    { code: 'captain_late', label: 'تأخر الكابتن' },
    { code: 'other', label: 'سبب آخر' },
  ];

  const cancelDlg = document.createElement('dialog');
  cancelDlg.id = 'merchantCancelAcceptedDialog';
  cancelDlg.className = 'merchant-cancel-dialog';
  cancelDlg.setAttribute('aria-labelledby', 'merchantCancelAcceptedTitle');
  cancelDlg.innerHTML = `
    <form id="merchantCancelForm" class="merchant-cancel-body" novalidate>
      <div class="merchant-cancel-head">
        <h3 id="merchantCancelAcceptedTitle">إلغاء الطلب المقبول</h3>
        <div class="mut merchant-cancel-order-ref" id="cancelAcceptedOrderRef"></div>
      </div>
      <fieldset class="cancel-reason-fieldset">
        <legend class="cancel-reason-legend">اختر سبب إلغاء الطلب</legend>
        <div class="cancel-reason-list">
          ${CANCEL_ACCEPTED_REASONS.map((r) => `
            <div class="cancel-reason-option">
              <input type="radio" id="cancelReason_${r.code}" name="reason_code" value="${r.code}">
              <label for="cancelReason_${r.code}" class="cancel-reason-label">${esc(r.label)}</label>
            </div>
          `).join('')}
        </div>
      </fieldset>
      <div id="cancelReasonOtherWrap" class="cancel-reason-other hide">
        <label for="cancelReasonOtherInput" class="cancel-reason-other-label">سبب الإلغاء (مطلوب، بحد أقصى 200 حرف)</label>
        <textarea id="cancelReasonOtherInput" name="reason_text" rows="2" maxlength="200" placeholder="اكتب سبب الإلغاء هنا..." aria-describedby="cancelReasonCounter cancelReasonError"></textarea>
        <div class="cancel-reason-meta">
          <span id="cancelReasonError" class="cancel-reason-error" aria-live="polite"></span>
          <span id="cancelReasonCounter" class="cancel-reason-counter mut" dir="ltr">0 / 200</span>
        </div>
      </div>
      <div class="merchant-cancel-actions">
        <button type="submit" class="bad" id="merchantCancelConfirmBtn" disabled>تأكيد الإلغاء</button>
        <button type="button" class="sec" id="merchantCancelBackBtn">رجوع</button>
      </div>
    </form>`;
  document.body.appendChild(cancelDlg);

  let cancelTargetOrderId = null;
  let cancelSubmitting = false;
  let otherTouched = false;
  const cancelForm = cancelDlg.querySelector('#merchantCancelForm');
  const cancelOtherWrap = cancelDlg.querySelector('#cancelReasonOtherWrap');
  const cancelOtherInput = cancelDlg.querySelector('#cancelReasonOtherInput');
  const cancelCounterEl = cancelDlg.querySelector('#cancelReasonCounter');
  const cancelErrorEl = cancelDlg.querySelector('#cancelReasonError');
  const cancelConfirmBtn = cancelDlg.querySelector('#merchantCancelConfirmBtn');
  const cancelBackBtn = cancelDlg.querySelector('#merchantCancelBackBtn');
  const cancelOrderRefEl = cancelDlg.querySelector('#cancelAcceptedOrderRef');

  function syncCancelDialogState() {
    const selectedRadio = cancelForm.querySelector('input[name="reason_code"]:checked');
    const code = selectedRadio?.value || '';
    const isOther = code === 'other';
    cancelOtherWrap.classList.toggle('hide', !isOther);
    cancelOtherInput.required = isOther;

    const rawText = cancelOtherInput.value || '';
    const rawLen = Array.from(rawText).length;
    const trimmed = rawText.trim();
    const trimmedLen = Array.from(trimmed).length;
    cancelCounterEl.textContent = `${rawLen} / 200`;
    cancelCounterEl.classList.toggle('is-limit', rawLen >= 180);

    let errMsg = '';
    let valid = Boolean(code);
    if (isOther) {
      if (trimmedLen === 0) {
        valid = false;
        if (otherTouched) errMsg = 'يرجى كتابة سبب الإلغاء';
      } else if (trimmedLen > 200) {
        valid = false;
        errMsg = 'يجب ألا يتجاوز سبب الإلغاء 200 حرف';
      }
    }
    cancelErrorEl.textContent = errMsg;
    cancelOtherInput.setAttribute('aria-invalid', errMsg ? 'true' : 'false');
    cancelConfirmBtn.disabled = cancelSubmitting || !valid;
  }

  function openCancelAcceptedModal(orderId) {
    const o = orders.get(orderId);
    if (!o || o.status !== 'accepted') return;
    cancelTargetOrderId = o.id;
    cancelSubmitting = false;
    otherTouched = false;
    cancelForm.reset();
    cancelConfirmBtn.textContent = 'تأكيد الإلغاء';
    cancelOrderRefEl.innerHTML = `طلب <b dir="ltr">${esc(serialNo(o))}</b> — ${esc(o.customer_address || '—')}`;
    syncCancelDialogState();
    if (!cancelDlg.open) cancelDlg.showModal();
  }

  cancelForm.addEventListener('change', (e) => {
    if (e.target.name === 'reason_code') {
      syncCancelDialogState();
      if (e.target.value === 'other') cancelOtherInput.focus();
    }
  });
  cancelOtherInput.addEventListener('input', () => {
    otherTouched = true;
    syncCancelDialogState();
  });
  cancelOtherInput.addEventListener('blur', () => {
    if (cancelForm.querySelector('input[name="reason_code"]:checked')?.value === 'other') {
      otherTouched = true;
      syncCancelDialogState();
    }
  });
  cancelBackBtn.addEventListener('click', () => {
    if (!cancelSubmitting && cancelDlg.open) cancelDlg.close();
  });
  cancelDlg.addEventListener('click', (e) => {
    if (e.target === cancelDlg && !cancelSubmitting) cancelDlg.close();
  });
  cancelDlg.addEventListener('close', () => {
    cancelTargetOrderId = null;
    cancelSubmitting = false;
  });
  cancelForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (cancelSubmitting || cancelTargetOrderId == null) return;
    const code = cancelForm.querySelector('input[name="reason_code"]:checked')?.value || '';
    if (code === 'other') otherTouched = true;
    syncCancelDialogState();
    if (cancelConfirmBtn.disabled) return;

    const payload = { reason_code: code };
    if (code === 'other') payload.reason_text = cancelOtherInput.value.trim();

    cancelSubmitting = true;
    cancelConfirmBtn.disabled = true;
    cancelConfirmBtn.textContent = 'جاري الإلغاء...';
    cancelBackBtn.disabled = true;
    try {
      const targetId = cancelTargetOrderId;
      const res = await act(() => api(`/merchant/orders/${targetId}/cancel-accepted`, 'POST', payload), 'تم إلغاء الطلب وإبلاغ الكابتن');
      if (res) {
        cancelSubmitting = false;
        if (cancelDlg.open) cancelDlg.close();
        await load();
      } else {
        await load();
      }
    } finally {
      cancelSubmitting = false;
      cancelBackBtn.disabled = false;
      cancelConfirmBtn.textContent = 'تأكيد الإلغاء';
      syncCancelDialogState();
    }
  });

  const onTbl = (e) => {
    const capEl = e.target.closest('[data-cap]');
    if (capEl) { e.preventDefault(); captainModal(orders.get(Number(capEl.dataset.cap))?.captain); return; }
    const selEl = e.target.closest('[data-sel]');
    if (selEl) { switchTab('live'); select(Number(selEl.dataset.sel)); return; }
    const canEl = e.target.closest('[data-cancel]');
    if (canEl && confirm('إلغاء الطلب؟')) act(() => api(`/merchant/orders/${canEl.dataset.cancel}/cancel`, 'POST'), 'تم الإلغاء');
    const canAccEl = e.target.closest('[data-cancel-accepted]');
    if (canAccEl) openCancelAcceptedModal(Number(canAccEl.dataset.cancelAccepted));
  };
  $('#rows').onclick = onTbl;
  $('#liveRows').onclick = onTbl;

  function select(id) {
    selected = id;
    render();
    track(orders.get(id));
  }

  function track(o) {
    if (!o) return;
    destMarkers.forEach((m) => m.remove()); destMarkers = [];
    const seq = ++routeSeq;
    if (routeLayer) { routeLayer.remove(); routeLayer = null; }
    const pts = [];
    if (o.merchant?.lat != null) {
      destMarkers.push(L.marker([o.merchant.lat, o.merchant.lng], { icon: emoji('🏪') }).addTo(tm).bindTooltip(`🏪 ${esc(o.merchant.name || user.business_name || 'المنشأة')}`));
      pts.push([o.merchant.lat, o.merchant.lng]);
    }
    if (o.customer_lat != null) {
      destMarkers.push(L.marker([o.customer_lat, o.customer_lng], { icon: emoji('📍') }).addTo(tm).bindTooltip(`📍 ${esc(o.customer_address || '')}`));
      pts.push([o.customer_lat, o.customer_lng]);
    }
    $('#trkinfo').innerHTML = `طلب <b dir="ltr">${esc(serialNo(o))}</b> (📍 ${esc(o.customer_address || '—')}): ${badge(o.status)}${o.eta_minutes ? ` — الوصول خلال ~<b>${esc(Number(o.eta_minutes) || 0)}</b> دقيقة` : ''}`;
    if (o.captain?.lat != null) {
      moveCaptain(o.captain.lat, o.captain.lng, o.captain.name, false);
      pts.push([o.captain.lat, o.captain.lng]);
      const dest = o.status === 'accepted' ? o.merchant : { lat: o.customer_lat, lng: o.customer_lng };
      if (dest?.lat != null) {
        lastRouteTime = Date.now();
        makeRoute(tm, [o.captain.lat, o.captain.lng], [dest.lat, dest.lng]).then((layer) => {
          if (seq !== routeSeq || selected !== o.id) {
            try { layer.remove(); } catch {}
            return;
          }
          if (routeLayer) { try { routeLayer.remove(); } catch {} }
          routeLayer = layer;
        });
      }
    } else if (capMarker) {
      capMarker.remove(); capMarker = null;
    }
    if (pts.length) fitMapToPoints(tm, pts);
  }

  function moveCaptain(lat, lng, name = 'الكابتن', pan = true) {
    const safeCapTip = `🛵 ${esc(name || 'الكابتن')}`;
    if (!capMarker) capMarker = L.marker([lat, lng], { icon: emoji('🛵') }).addTo(tm).bindTooltip(safeCapTip);
    else {
      animateMarker(capMarker, [lat, lng]);
      capMarker.setTooltipContent?.(safeCapTip) || capMarker.bindTooltip(safeCapTip);
    }
    if (pan) tm.panTo([lat, lng]);
  }

  let supportPhone = null;
  const supportBtn = $('#merchantSupportBtn');
  const syncSupportBtn = (phoneVal) => {
    supportPhone = phoneVal && String(phoneVal).trim() ? String(phoneVal).trim() : null;
    if (!supportBtn) return;
    if (supportPhone) {
      const telUri = `tel:${supportPhone.replace(/\s+/g, '')}`;
      supportBtn.disabled = false;
      supportBtn.innerHTML = '<span aria-hidden="true">📞</span><span>الدعم</span>';
      supportBtn.title = '📞 اتصل بالدعم';
      supportBtn.setAttribute('aria-label', '📞 اتصل بالدعم');
      supportBtn.dataset.tel = telUri;
      supportBtn.setAttribute('href', telUri);
    } else {
      supportBtn.disabled = true;
      supportBtn.innerHTML = '<span aria-hidden="true">📞</span><span>الدعم</span>';
      supportBtn.title = 'الدعم غير متوفر حالياً';
      supportBtn.setAttribute('aria-label', 'الدعم غير متوفر حالياً');
      supportBtn.dataset.tel = '';
      supportBtn.removeAttribute('href');
    }
  };
  supportBtn?.addEventListener('click', () => {
    if (supportBtn.disabled || !supportPhone) return;
    const telUri = `tel:${supportPhone.replace(/\s+/g, '')}`;
    window.location.href = telUri;
  });
  const loadSupport = async () => {
    try {
      const s = await api('/merchant/support');
      syncSupportBtn(s?.support_phone);
    } catch {
      syncSupportBtn(null);
    }
  };

  render();

  const load = async () => {
    try {
      const list = await api('/merchant/orders');
      const liveIds = new Set(list.map((o) => o.id));
      for (const existingId of orders.keys()) {
        if (!liveIds.has(existingId)) orders.delete(existingId);
      }
      list.forEach((o) => {
        if (hasLoadedOnce && !seenOrderIds.has(o.id)) {
          enteringOrderIds.add(o.id);
          setTimeout(() => enteringOrderIds.delete(o.id), 450);
        }
        seenOrderIds.add(o.id);
        orders.set(o.id, o);
      });
      if (!selected) {
        const firstLive = list.find((o) => LIVE.includes(o.status));
        if (firstLive) selected = firstLive.id;
      }
      hasLoadedOnce = true;
    } finally {
      isInitialLoading = false;
      render();
    }
  };
  load();
  loadSupport();

  connectWs((m) => {
    if (m.type === 'notification') {
      getNotificationsController()?.handleWsNotification(m);
    } else if (m.type === 'order') {
      const prev = orders.get(m.order.id);
      upsert(m.order);
      if (prev && prev.status !== m.order.status && m.order.status === 'accepted') toast(`الكابتن ${m.order.captain?.name} قبل الطلب #${m.order.id}`);
      if (m.order.status === 'expired') toast(`لم يتوفر كابتن للطلب #${m.order.id}`);
    } else if (m.type === 'order_update') {
      const o = orders.get(m.order_id);
      const txt = m.status_text || m.message || 'جاري البحث عن كابتن آخر...';
      if (o) {
        o.status_text = txt;
        render();
        if (selected === o.id) track(o);
      }
      toast(txt);
    } else if (m.type === 'admin_notice' && m.message) {
      toast(m.message, 7000);
    } else if (m.type === 'loc') {
      const o = orders.get(m.order_id);
      if (o) { o.captain = { ...o.captain, lat: m.lat, lng: m.lng }; o.eta_minutes = m.eta_minutes; render(); }
      if (selected === m.order_id) {
        moveCaptain(m.lat, m.lng, o?.captain?.name || 'الكابتن');
        if (o && Date.now() - lastRouteTime > 30000) {
          if (routeLayer) { routeLayer.remove(); routeLayer = null; }
          const dest = o.status === 'accepted' ? o.merchant : { lat: o.customer_lat, lng: o.customer_lng };
          if (dest?.lat != null) {
            lastRouteTime = Date.now();
            const seq = ++routeSeq;
            makeRoute(tm, [m.lat, m.lng], [dest.lat, dest.lng]).then((layer) => {
              if (seq !== routeSeq || selected !== o.id) {
                try { layer.remove(); } catch {}
                return;
              }
              if (routeLayer) { try { routeLayer.remove(); } catch {} }
              routeLayer = layer;
            });
          }
        }
      }
    }
  });
  setInterval(load, 60_000);
});
