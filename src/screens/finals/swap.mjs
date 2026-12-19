const CARD = "[data-swap-team]";

function compatible(from, to) {
  return to && !to.disabled && from.dataset.swapGroup === to.dataset.swapGroup
    && from.dataset.swapTable !== to.dataset.swapTable;
}

function exchange(from, to) {
  return { ids: [from.dataset.swapTeam, to.dataset.swapTeam],
    first: from.dataset.swapTable, second: to.dataset.swapTable };
}

function lift(drag) {
  const { card, doc } = drag;
  const copy = doc.createElement("div");
  copy.appendChild(card.querySelector(".g-finals__team").cloneNode(true));
  copy.setAttribute("inert", "");
  copy.setAttribute("aria-hidden", "true");
  copy.classList.add("g-finals", "g-finals__ghost");
  doc.body.appendChild(copy);
  drag.bounds = copy.getBoundingClientRect();
  drag.copy = copy;
  card.setAttribute("data-dragging", "");
  for (const other of drag.cards) {
    if (compatible(card, other)) other.setAttribute("data-can-drop", "");
  }
}

function follow(drag) {
  const { card, doc, x, y, bounds } = drag;
  // Keep the target name readable and the preview inside a narrow viewport.
  const left = Math.max(8, Math.min(x - bounds.width / 2, doc.documentElement.clientWidth - bounds.width - 8));
  const top = y > bounds.height + 60 ? y - bounds.height - 48 : y + 48;
  drag.copy.style.transform = `translate(${left}px, ${top}px)`;
  const over = doc.elementFromPoint(x, y)?.closest(CARD);
  const target = compatible(card, over) && drag.cards.includes(over) ? over : null;
  if (target === drag.target) return;
  drag.target?.removeAttribute("data-drop");
  drag.target = target;
  target?.setAttribute("data-drop", "");
}

function scrollEdge(drag, win, stop) {
  if (!drag.card.isConnected || drag.card.disabled) return stop();
  const speed = drag.y < 60 ? -12 : drag.y > win.innerHeight - 60 ? 12 : 0;
  if (speed) {
    win.scrollBy(0, speed);
    follow(drag);
  }
  drag.frame = win.requestAnimationFrame(() => scrollEdge(drag, win, stop));
}

// Pointer capture keeps a drag alive between tables. On touch screens the grip
// owns the gesture so the rest of a card remains available for page scrolling.
export function wireDraftCards(root, events, visit, pick, swap) {
  const doc = root.ownerDocument;
  const win = doc.defaultView ?? globalThis;
  const cards = () => [...root.querySelectorAll(CARD)];
  let drag = null, suppressClick = false;
  const stop = () => {
    if (!drag) return;
    if (drag.frame != null) win.cancelAnimationFrame(drag.frame);
    if (drag.copy) {
      suppressClick = true;
      drag.copy.remove();
      drag.card.removeAttribute("data-dragging");
      drag.target?.removeAttribute("data-drop");
      for (const card of drag.cards) card.removeAttribute("data-can-drop");
    }
    drag = null;
  };
  events.on("pointerdown", CARD, (event, card) => {
    suppressClick = false;
    if (event.isPrimary === false) return stop();
    if (drag || visit.busy || event.button !== 0 || card.disabled) return;
    if (event.pointerType === "touch" && !event.target.closest(".g-finals__grip")) return;
    card.setPointerCapture(event.pointerId);
    drag = { card, doc, cards: cards(), id: event.pointerId, startX: event.clientX, startY: event.clientY };
  });
  events.on("pointermove", CARD, event => {
    if (!drag || drag.id !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!drag.copy) {
      if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 6) return;
      lift(drag);
      scrollEdge(drag, win, stop);
    }
    if (drag) follow(drag);
  });
  events.on("pointerup", CARD, event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.copy) follow(Object.assign(drag, { x: event.clientX, y: event.clientY }));
    const { card, target } = drag;
    stop();
    if (target && root.contains(target)) swap(card, exchange(card, target));
  });
  for (const kind of ["pointercancel", "lostpointercapture"]) {
    events.on(kind, CARD, event => { if (event.pointerId === drag?.id) stop(); });
  }
  events.on("touchmove", CARD, event => {
    if (drag?.copy && event.cancelable) event.preventDefault();
  });
  events.on("dragstart", CARD, event => event.preventDefault());
  events.on("click", CARD, (event, card) => {
    if (visit.busy || (suppressClick && event.detail)) return;
    const source = cards().find(item => item.dataset.swapTeam === visit.swapEntry);
    if (source && compatible(source, card)) swap(card, exchange(source, card));
    else pick(source === card ? "" : card.dataset.swapTeam);
  });
  events.on("click", "[data-cancel-swap]", () => pick(""));
  events.on("click", "[data-undo-swap]", (_, button) => {
    if (visit.lastSwap) swap(button, { ...visit.lastSwap, undo: true });
  });
  const escape = event => {
    if (event.key !== "Escape") return;
    stop();
    if (visit.swapEntry) pick("");
  };
  doc.body.addEventListener("keydown", escape);
  win.addEventListener?.("blur", stop);
  events.own(() => {
    stop();
    doc.body.removeEventListener("keydown", escape);
    win.removeEventListener?.("blur", stop);
  });
}
