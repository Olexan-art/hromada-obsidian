// Forwards the container's port 9223 to Obsidian's DevTools port (Chromium only listens on 127.0.0.1).
const net = require("node:net");
net
  .createServer((a) => {
    const b = net.connect(9222, "127.0.0.1");
    a.pipe(b).pipe(a);
    const end = () => (a.destroy(), b.destroy());
    a.on("error", end).on("close", end);
    b.on("error", end).on("close", end);
  })
  .listen(9223, "0.0.0.0");
