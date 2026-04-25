import { spawn, execSync } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";

const NGROK_CONFIG_DIR = path.join(os.homedir(), ".ngrok2");
const NGROK_CONFIG_FILE = path.join(NGROK_CONFIG_DIR, "ngrok.yml");
const NGROK_PID_FILE = path.join(os.homedir(), ".9router", "tunnel", ".ngrok.pid");

let ngrokProcess = null;
let ngrokExitHandler = null;

/**
 * Check if ngrok is installed
 */
export function isNgrokInstalled() {
  try {
    execSync("which ngrok", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if ngrok process is running
 */
export function isNgrokRunning() {
  if (ngrokProcess && !ngrokProcess.killed) return true;

  try {
    if (!fs.existsSync(NGROK_PID_FILE)) return false;
    const pid = parseInt(fs.readFileSync(NGROK_PID_FILE, "utf8").trim(), 10);
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Configure ngrok with auth token
 */
export function configureNgrok(authToken) {
  if (!authToken) throw new Error("Auth token is required");

  try {
    execSync(`ngrok config add-authtoken ${authToken}`, { stdio: "ignore" });
    return true;
  } catch (error) {
    throw new Error(`Failed to configure ngrok: ${error.message}`);
  }
}

/**
 * Get current ngrok auth token from config
 */
export function getNgrokAuthToken() {
  try {
    if (!fs.existsSync(NGROK_CONFIG_FILE)) return null;
    const config = fs.readFileSync(NGROK_CONFIG_FILE, "utf8");
    const match = config.match(/authtoken:\s*([^\s]+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * Start ngrok tunnel
 * @param {number} localPort - Local port to expose
 * @param {string} domain - Optional fixed domain (e.g., "myapp.ngrok.app")
 */
export async function startNgrok(localPort, domain = null) {
  if (!isNgrokInstalled()) {
    throw new Error("ngrok is not installed. Install it from https://ngrok.com/download");
  }

  const authToken = getNgrokAuthToken();
  if (!authToken) {
    throw new Error("ngrok auth token not configured. Please configure it first.");
  }

  if (isNgrokRunning()) {
    throw new Error("ngrok is already running");
  }

  return new Promise((resolve, reject) => {
    // Build ngrok command args
    const args = ["http", `${localPort}`, "--log=stdout"];
    // Only add domain if it's provided and not empty
    if (domain && domain.trim()) {
      args.push("--domain", domain.trim());
    }

    console.log("[ngrok] Starting with args:", args);

    // Start ngrok
    ngrokProcess = spawn("ngrok", args, {
      stdio: ["ignore", "pipe", "pipe"],
      detached: false
    });

    let resolved = false;
    let output = "";

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        killNgrok();
        reject(new Error("ngrok startup timeout"));
      }
    }, 30000);

    const parseUrl = (text) => {
      // Look for: url=https://xxxx.ngrok-free.app or url=https://xxxx.ngrok-free.dev
      const match = text.match(/url=(https:\/\/[a-zA-Z0-9-]+\.(?:ngrok-free\.dev|ngrok\.app|ngrok-free\.app|ngrok\.io)[^\s]*)/i);
      if (match) return match[1];

      // Fallback: any https url containing ngrok
      const fallbackMatch = text.match(/url=(https:\/\/[^\s]*ngrok[^\s]*)/i);
      return fallbackMatch ? fallbackMatch[1] : null;
    };

    const handleData = (data) => {
      const chunk = data.toString();
      output += chunk;

      // Debug: log output
      console.log("[ngrok] Output chunk:", chunk);

      // Check for custom domain error (ERR_NGROK_313)
      if (output.includes("ERR_NGROK_313") || output.includes("Only paid plans may create endpoints with custom subdomains")) {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          killNgrok();
          reject(new Error("Custom domains require a paid ngrok plan. Please remove the custom domain to use a free random URL, or upgrade your plan at https://dashboard.ngrok.com/billing/choose-a-plan"));
        }
        return;
      }

      // Check for ACL policy error (ERR_NGROK_316)
      if (output.includes("ERR_NGROK_316") || output.includes("credential ACL policy does not permit")) {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          killNgrok();
          reject(new Error("ngrok account ACL policy error. This authtoken may be restricted or expired. Please check your ngrok dashboard at https://dashboard.ngrok.com or generate a new authtoken."));
        }
        return;
      }

      const url = parseUrl(output);
      console.log("[ngrok] Parsed URL:", url);
      if (url && !resolved) {
        resolved = true;
        clearTimeout(timeout);

        // Save PID
        try {
          const pidDir = path.dirname(NGROK_PID_FILE);
          if (!fs.existsSync(pidDir)) fs.mkdirSync(pidDir, { recursive: true });
          fs.writeFileSync(NGROK_PID_FILE, ngrokProcess.pid.toString(), "utf8");
        } catch (e) {
          console.error("Failed to save ngrok PID:", e);
        }

        console.log("[ngrok] Tunnel started successfully:", url);
        resolve({ tunnelUrl: url });
      }
    };

    ngrokProcess.stdout.on("data", handleData);
    ngrokProcess.stderr.on("data", handleData);

    ngrokProcess.on("error", (err) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        reject(err);
      }
    });

    ngrokProcess.on("exit", (code, signal) => {
      console.log("[ngrok] Process exited with code:", code, "signal:", signal);
      console.log("[ngrok] Output so far:", output);
      ngrokProcess = null;
      try { fs.unlinkSync(NGROK_PID_FILE); } catch { /* ignore */ }

      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        reject(new Error(`ngrok exited with code ${code}, signal ${signal}`));
      } else if (ngrokExitHandler) {
        ngrokExitHandler();
      }
    });
  });
}

/**
 * Kill ngrok process
 */
export function killNgrok() {
  if (ngrokProcess && !ngrokProcess.killed) {
    try {
      ngrokProcess.kill("SIGTERM");
      setTimeout(() => {
        if (ngrokProcess && !ngrokProcess.killed) {
          ngrokProcess.kill("SIGKILL");
        }
      }, 5000);
    } catch (e) {
      console.error("Failed to kill ngrok process:", e);
    }
  }

  // Also try to kill by PID file
  try {
    if (fs.existsSync(NGROK_PID_FILE)) {
      const pid = parseInt(fs.readFileSync(NGROK_PID_FILE, "utf8").trim(), 10);
      if (pid) {
        try {
          process.kill(pid, "SIGTERM");
          setTimeout(() => {
            try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
          }, 5000);
        } catch { /* ignore */ }
      }
      fs.unlinkSync(NGROK_PID_FILE);
    }
  } catch (e) {
    console.error("Failed to kill ngrok by PID:", e);
  }

  ngrokProcess = null;
}

/**
 * Set handler for unexpected ngrok exit
 */
export function setNgrokExitHandler(handler) {
  ngrokExitHandler = handler;
}
