const screen = document.getElementById("screen");
const tabs = document.getElementById("tabs");
const statusText = document.getElementById("status");
let socket;
let canControl = false;
const modifiers = (event) => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
function send(type, event) {
  if (canControl && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type, event }));
}
function connect() {
  socket?.close();
  if (!tabs.value) return;
  const url = new URL("socket", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("pageId", tabs.value);
  const current = new WebSocket(url);
  socket = current;
  current.onopen = () => { if (socket === current) statusText.textContent = "Live · read only"; };
  current.onclose = current.onerror = () => { if (socket === current) statusText.textContent = "View closed — reopen from Hermes Hub"; };
  current.onmessage = (message) => {
    if (socket !== current) return;
    const frame = JSON.parse(message.data);
    if (frame.type === "viewState") {
      canControl = frame.canControl === true;
      statusText.textContent = canControl ? "Live · you have control" : "Read only · choose Take over in Hermes Hub";
      return;
    }
    const image = new Image();
    image.onload = () => {
      if (socket !== current) return;
      screen.width = image.width; screen.height = image.height;
      screen.getContext("2d").drawImage(image, 0, 0);
    };
    image.src = `data:image/jpeg;base64,${frame.data}`;
  };
}
async function refresh() {
  try {
    const response = await fetch(new URL("pages", location.href));
    if (!response.ok) throw new Error("expired");
    const { pages, canControl: control } = await response.json();
    canControl = control === true;
    const selected = tabs.value;
    tabs.replaceChildren(...pages.map((page) => new Option(page.title, page.id)));
    if (pages.some((page) => page.id === selected)) tabs.value = selected;
    if (!socket || selected !== tabs.value || socket.readyState === WebSocket.CLOSED) connect();
  } catch { statusText.textContent = "View expired — reopen from Hermes Hub"; socket?.close(); }
}
tabs.onchange = connect;
document.getElementById("refresh").onclick = refresh;
for (const [domType, inputType] of [["mousedown", "mousePressed"], ["mouseup", "mouseReleased"], ["mousemove", "mouseMoved"], ["wheel", "mouseWheel"]]) {
  screen.addEventListener(domType, (event) => {
    event.preventDefault();
    // Focusing an oversized canvas must not scroll it between coordinate reads.
    if (domType === "mousedown") screen.focus({ preventScroll: true });
    const rect = screen.getBoundingClientRect();
    send("mouseEvent", { type: inputType, x: (event.clientX - rect.left) * screen.width / rect.width, y: (event.clientY - rect.top) * screen.height / rect.height,
      button: domType === "mousemove" || domType === "wheel" ? "none" : ["left", "middle", "right"][event.button],
      modifiers: modifiers(event), clickCount: event.detail || 1, deltaX: event.deltaX || 0, deltaY: event.deltaY || 0 });
  }, { passive: false });
}
screen.oncontextmenu = (event) => event.preventDefault();
for (const type of ["keydown", "keyup"]) screen.addEventListener(type, (event) => {
  // Let the browser deliver its paste event; clipboard text never enters a URL.
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
  event.preventDefault();
  send("keyEvent", { type: type === "keydown" ? "keyDown" : "keyUp", key: event.key, code: event.code, keyCode: event.keyCode,
    text: type === "keydown" && event.key.length === 1 && !event.metaKey && !event.ctrlKey ? event.key : undefined, modifiers: modifiers(event) });
});
screen.addEventListener("paste", (event) => {
  event.preventDefault();
  const text = event.clipboardData?.getData("text/plain") ?? "";
  const characters = Array.from(text);
  for (let offset = 0; offset < characters.length; offset += 1000) {
    send("paste", { text: characters.slice(offset, offset + 1000).join("") });
  }
});
void refresh();
