const http = require("http");
const fs = require("fs");
const path = require("path");

const port = process.env.PORT || 8080;
const indexPath = path.join(__dirname, "index.html");

http.createServer((req, res) => {
  fs.readFile(indexPath, (err, file) => {
    if (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Не удалось открыть index.html");
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(file);
  });
}).listen(port, "0.0.0.0");
