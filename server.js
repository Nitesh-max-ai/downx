
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { spawn, execFile } = require("child_process");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = 3000;
const YTDLP = path.join(__dirname, "yt-dlp.exe");

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

app.use("/api/", rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: { error: "Too many requests. Please try again later." }
}));

function checkUrl(value) {
  let u;

  try {
    u = new URL(value);
  } catch {
    throw new Error("Please enter a valid URL.");
  }

  if (!["http:", "https:"].includes(u.protocol)) {
    throw new Error("Only HTTP and HTTPS links are allowed.");
  }

  const host = u.hostname.toLowerCase();

  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".local") ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    throw new Error("This address is not allowed.");
  }

  return u.href;
}

const infoCache = new Map();
const CACHE_TIME = 5 * 60 * 1000;

function runYtDlp(args, timeout = 45000) {
  return new Promise((resolve, reject) => {
    execFile(
      YTDLP,
      args,
      { timeout, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(
            (stderr || error.message || "Command failed").trim().slice(-1500)
          ));
        } else {
          resolve(stdout);
        }
      }
    );
  });
}

async function getInfo(url) {
  const cached = infoCache.get(url);

  if (cached && Date.now() - cached.time < CACHE_TIME) {
    return cached.data;
  }

  const stdout = await runYtDlp([
    "--dump-single-json",
    "--no-warnings",
    "--no-playlist",
    "--skip-download",
    "--socket-timeout", "12",
    "--retries", "1",
    "--extractor-retries", "1",
    url
  ]);

  const info = JSON.parse(stdout);

  const data = {
    title: info.title || "Untitled media",
    thumbnail: info.thumbnail || null,
    duration: info.duration || null
  };

  infoCache.set(url, { time: Date.now(), data });

  if (infoCache.size > 100) {
    infoCache.delete(infoCache.keys().next().value);
  }

  return data;
}

app.post("/api/info", async (req, res) => {
  try {
    const url = checkUrl(req.body.url);
    const info = await getInfo(url);
    res.json(info);
  } catch (error) {
    console.error("Info error:", error.message);
    res.status(400).json({
      error: error.message || "Could not read this media link."
    });
  }
});

// Direct streaming download
app.get("/api/download", (req, res) => {
  let child;

  try {
    const url = checkUrl(req.query.url);
    const mode = req.query.mode === "audio" ? "audio" : "video";
    const quality = String(req.query.quality || "best");

    const allowed = [
      "best", "360", "480", "720",
      "1080", "1440", "2160", "4320"
    ];

    if (!allowed.includes(quality)) {
      return res.status(400).send("Invalid video quality.");
    }

    const args = [
      "--no-playlist",
      "--no-warnings",
      "--no-progress",
      "--no-part",
      "--socket-timeout", "15",
      "--retries", "1",
      "--fragment-retries", "1"
    ];

    if (mode === "audio") {
      args.push(
        "-x",
        "--audio-format", "mp3",
        "--audio-quality", "0",
        "-o", "-"
      );

      res.setHeader(
        "Content-Disposition",
        'attachment; filename="DownX-audio.mp3"'
      );
      res.setHeader("Content-Type", "audio/mpeg");

    } else {
      const format = quality === "best"
        ? "best"
        : `best[height<=${quality}]/best`;

      args.push(
        "-f", format,
        "-o", "-"
      );

      res.setHeader(
        "Content-Disposition",
        'attachment; filename="DownX-video.mp4"'
      );
      res.setHeader("Content-Type", "application/octet-stream");
    }

    args.push(url);

    child = spawn(YTDLP, args, {
      windowsHide: true
    });

    let errorText = "";

    child.stderr.on("data", chunk => {
      errorText += chunk.toString();
      if (errorText.length > 5000) {
        errorText = errorText.slice(-5000);
      }
    });

    child.on("error", error => {
      console.error("Download process error:", error.message);
      if (!res.headersSent) {
        res.status(500).end("Could not start downloader.");
      } else {
        res.destroy(error);
      }
    });

    child.stdout.pipe(res);

    child.on("close", code => {
      if (code !== 0) {
        console.error("yt-dlp error:", errorText.slice(-1500));

        if (!res.headersSent) {
          res.status(500).end(
            "Download failed. Check whether this link is supported."
          );
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
    });

    req.on("close", () => {
      if (!res.writableEnded && child && !child.killed) {
        child.kill();
      }
    });

  } catch (error) {
    console.error("Download error:", error.message);

    if (!res.headersSent) {
      res.status(400).send(error.message || "Download failed.");
    }
  }
});

app.listen(PORT, () => {
  console.log(`DownX is running at http://localhost:${PORT}`);
});
