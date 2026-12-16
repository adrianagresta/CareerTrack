import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import * as path from "path";
import { fileURLToPath } from "url";
import * as fs from "fs";
import puppeteer, { type ElementHandle, type HTTPRequest, type Page } from "puppeteer";
import * as os from "os";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const blockedAddressRanges = new BlockList();
const blockedAddressSubnets: Array<[string, number, "ipv4" | "ipv6"]> = [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.0.2.0", 24, "ipv4"],
  ["192.88.99.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["240.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"],
  ["::1", 128, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["100::", 64, "ipv6"],
  ["2001:db8::", 32, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
];
for (const [address, prefix, family] of blockedAddressSubnets) {
  blockedAddressRanges.addSubnet(address, prefix, family);
}

interface ParsedJobDetails {
  jobTitle: string;
  companyName: string;
  maxSalary: number | null;
  minSalary: number | null;
  locationType: "OnSite" | "Hybrid" | "Remote";
  workLocation: string;
}

interface ApplicationLogEntry {
  company: string;
  position: string;
  status: string;
  locationType: string;
}

interface LegacyApplicationRow {
  id: string | number;
  company: string;
  position: string;
  status: string | null;
  status_date?: string | null;
  applied_date?: string | null;
  url: string | null;
  location: string | null;
  location_type: string | null;
  salary: string | null;
  salary_min: number | null;
  salary_max: number | null;
  desired_salary_min: number | null;
  desired_salary_max: number | null;
  notes: string | null;
  pdf_data: string | null;
  version: number | null;
  is_deleted: number | null;
  updated_at: number | null;
  created_at: string | number | null;
}

interface UserRecord {
  id: number;
  first_name: string;
  last_name: string;
  login: string;
  email: string;
  is_active: number;
  is_admin: number;
}

interface StoredUser extends UserRecord {
  password_hash: string;
}

interface AuthenticatedUser extends Omit<UserRecord, "is_active" | "is_admin"> {
  is_active: boolean;
  is_admin: boolean;
}

/**
 * Converts a database user row to the public account shape without its hash.
 */
function toAuthenticatedUser(user: UserRecord): AuthenticatedUser {
  return {
    id: user.id,
    first_name: user.first_name,
    last_name: user.last_name,
    login: user.login,
    email: user.email,
    is_active: Boolean(user.is_active),
    is_admin: Boolean(user.is_admin),
  };
}

const SESSION_COOKIE_NAME = "careertrack_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Hashes a password with a unique random salt for database storage.
 */
function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  return `scrypt$${salt}$${scryptSync(password, salt, 64).toString("hex")}`;
}

/**
 * Verifies a submitted password against the stored scrypt hash.
 */
function verifyPassword(password: string, storedHash: string): boolean {
  const [algorithm, salt, expectedHash] = storedHash.split("$");
  if (algorithm !== "scrypt" || !salt || !expectedHash) return false;

  const expected = Buffer.from(expectedHash, "hex");
  const actual = scryptSync(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Returns an unexpired authenticated active user for the session cookie.
 */
function getSessionUser(req: express.Request): AuthenticatedUser | undefined {
  const sessionCookie = req.headers.cookie
    ?.split(";")
    .map(cookie => cookie.trim())
    .find(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))
    ?.slice(SESSION_COOKIE_NAME.length + 1);
  if (!sessionCookie) return undefined;

  const session = db.prepare(`
    SELECT users.id, users.first_name, users.last_name, users.login, users.email,
      users.is_active, users.is_admin
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.is_active = 1
  `).get(createHash("sha256").update(sessionCookie).digest("hex"), Date.now()) as UserRecord | undefined;

  return session ? toAuthenticatedUser(session) : undefined;
}

/**
 * Protects API routes by requiring a valid session for an active account.
 */
function requireAuthentication(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  const user = getSessionUser(req);
  if (!user) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }
  res.locals.user = user;
  next();
}

/**
 * Lists the current user's own applications and all owners who granted access.
 */
function getAccessibleOwnerIds(userId: number): number[] {
  const rows = db.prepare(`
    SELECT id FROM users WHERE id = ? AND is_active = 1
    UNION
    SELECT users.id
    FROM user_access
    JOIN users ON users.id = user_access.owner_user_id
    WHERE user_access.granted_user_id = ? AND users.is_active = 1
  `).all(userId, userId) as Array<{ id: number }>;
  return rows.map(row => row.id);
}

/**
 * Checks that an authenticated user may read or change an owner's applications.
 */
function canAccessOwner(userId: number, ownerId: number): boolean {
  return getAccessibleOwnerIds(userId).includes(ownerId);
}

/**
 * Logs a client-originated insert count and a concise timestamped summary for
 * each inserted application.
 */
function logClientApplicationAdditions(applications: ApplicationLogEntry[]): void {
  console.info(`[Sync] New applications added from client: ${applications.length}`);
  const loggedAt = new Date();
  for (const application of applications) {
    console.info('[Sync] New application from client', {
      date: loggedAt.toLocaleDateString(),
      time: loggedAt.toLocaleTimeString(),
      companyName: application.company,
      position: application.position,
      status: application.status,
      workLocationType: application.locationType,
    });
  }
}

/**
 * Allows only public HTTP(S) URLs, checking every resolved address to prevent
 * the job-page browser from reaching local or private network services.
 */
async function isSafePublicHttpUrl(rawUrl: string, hostCache: Map<string, Promise<boolean>>): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    (url.port && url.port !== "80" && url.port !== "443")
  ) {
    return false;
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    return false;
  }

  let hostCheck = hostCache.get(hostname);
  if (!hostCheck) {
    hostCheck = (async () => {
      const addresses = isIP(hostname)
        ? [{ address: hostname, family: isIP(hostname) }]
        : await lookup(hostname, { all: true, verbatim: true });

      // Reject mapped IPv6 addresses separately; adding their subnet to BlockList also matches IPv4 lookups.
      return addresses.length > 0 && addresses.every(({ address, family }) =>
        !(family === 6 && address.toLowerCase().startsWith("::ffff:")) &&
        !blockedAddressRanges.check(address, family === 4 ? "ipv4" : "ipv6")
      );
    })();
    hostCache.set(hostname, hostCheck);
  }

  try {
    return await hostCheck;
  } catch {
    return false;
  }
}

/**
 * Returns true when the given URL points to builtin.com or one of its subdomains.
 */
function isBuiltinHost(rawUrl: string): boolean {
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return hostname === "builtin.com" || hostname.endsWith(".builtin.com");
  } catch {
    return false;
  }
}

/**
 * Expands Built In's truncated job description by clicking the
 * "Read Full Description" button when present and waiting 1 second.
 */
async function expandBuiltinJobDescription(page: Page): Promise<void> {
  const buttonHandle = await page.evaluateHandle(() => {
    const matchingButtons = Array.from(document.querySelectorAll("button")).filter((button) =>
      Array.from(button.querySelectorAll("span")).some(
        (span) => span.textContent?.trim() === "Read Full Description",
      ),
    );
    const visibleButton = matchingButtons.find((button) => {
      const style = window.getComputedStyle(button);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
      const rect = button.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    return visibleButton ?? matchingButtons[0] ?? null;
  });

  try {
    const buttonElement = buttonHandle.asElement() as ElementHandle<HTMLButtonElement> | null;
    if (!buttonElement) {
      return;
    }

    await page.evaluate((el) => {
      (el as HTMLElement).scrollIntoView({ block: "center", inline: "center" });
    }, buttonElement);

    try {
      await buttonElement.click();
    } catch {
      await page.evaluate((el) => {
        (el as HTMLElement).click();
      }, buttonElement);
    }

    await new Promise((resolve) => setTimeout(resolve, 1000));
  } finally {
    await buttonHandle.dispose();
  }
}

/**
 * Retrieves visible job-posting text, using Built In's job-body container when
 * applicable. Throws when the page cannot be loaded or has no usable text.
 */
async function fetchJobDescription(url: string): Promise<string> {
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();
    const hostCache = new Map<string, Promise<boolean>>();
    await page.setRequestInterception(true);
    page.on("request", request => void continuePublicPageRequest(request, hostCache));

    await page.goto(url, { waitUntil: "networkidle2", timeout: 30000 });
    const isBuiltin = isBuiltinHost(url);
    let description: string;

    if (isBuiltin) {
      const selector = 'div[x-ref^="job-post-body-"]';
      await page.waitForSelector(selector, { timeout: 10000 });
      description = await page.$eval(selector, element => (element as HTMLElement).innerText.trim());
    } else {
      description = await page.evaluate(() => document.body?.innerText.trim() ?? "");
    }

    if (!description) {
      throw new Error("No visible job description text was found on the page.");
    }
    return description;
  } finally {
    if (browser) {
      await browser.close();
    }
  }
}

/**
 * Continues only public-network page requests and aborts unsafe destinations.
 */
async function continuePublicPageRequest(
  request: HTTPRequest,
  hostCache: Map<string, Promise<boolean>>,
): Promise<void> {
  try {
    const requestUrl = request.url();
    if (requestUrl.startsWith("data:") || requestUrl.startsWith("blob:")) {
      await request.continue();
    } else if (await isSafePublicHttpUrl(requestUrl, hostCache)) {
      await request.continue();
    } else {
      await request.abort("blockedbyclient");
    }
  } catch (error) {
    logError(error);
    try {
      await request.abort("failed");
    } catch (abortError) {
      logError(abortError);
    }
  }
}

/**
 * Sends extracted job text to the local LM Studio OpenAI-compatible endpoint
 * and validates the model's structured job details response.
 */
async function parseJobDescription(description: string): Promise<ParsedJobDetails> {
  const systemPrompt = 'The prompts you receive will consist of job descriptions (either plain text or as an HTML snipped). Parse out job title as jobTitle, company name as companyName, max salary offered as maxSalary, min salary offered as minSalary, job location type as locationType, and work location as workLocation. Valid values for locationType are OnSite for on site jobs, Hybrid for jobs with a hybrid work schedule, or Remote for jobs offering fully remote work. If the job is OnSite or Hybrid, list a single work location for the job giving preference to the city of chicago or surrounding suburbs. If the job is Remote, give workLocation as an empty string.';
  const response = await fetch("http://127.0.0.1:1234/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({
      model: "qwen2.5-coder-7b-instruct",
      temperature: 0.1,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "job_details",
          strict: true,
          schema: {
            type: "object",
            properties: {
              jobTitle: { type: "string" },
              companyName: { type: "string" },
              maxSalary: { type: ["number", "null"] },
              minSalary: { type: ["number", "null"] },
              locationType: { type: "string", enum: ["OnSite", "Hybrid", "Remote"] },
              workLocation: { type: "string" },
            },
            required: ["jobTitle", "companyName", "maxSalary", "minSalary", "locationType", "workLocation"],
            additionalProperties: false,
          },
        },
      },
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: `Job description:\n${description}\n\nReturn a JSON object with jobTitle, companyName, maxSalary, minSalary, locationType, and workLocation. Use numeric values (not formatted strings) for salaries and null when a salary is not stated.`,
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`LM Studio returned ${response.status}: ${await response.text()}`);
  }

  const completion = await response.json() as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = completion.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("LM Studio returned an empty completion.");
  }

  const parsed = JSON.parse(content) as Partial<ParsedJobDetails>;
  const validLocationTypes = ["OnSite", "Hybrid", "Remote"];
  const validSalary = (value: unknown): value is number | null =>
    value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);

  if (
    typeof parsed.jobTitle !== "string" ||
    typeof parsed.companyName !== "string" ||
    !validSalary(parsed.maxSalary) ||
    !validSalary(parsed.minSalary) ||
    typeof parsed.locationType !== "string" ||
    !validLocationTypes.includes(parsed.locationType) ||
    typeof parsed.workLocation !== "string"
  ) {
    throw new Error("LM Studio returned job details in an unexpected format.");
  }

  return parsed as ParsedJobDetails;
}

/**
 * Validates the requested job URL, retrieves its visible description, and
 * returns validated details from LM Studio; failures are reported as JSON.
 */
async function handleParseJobRequest(req: express.Request, res: express.Response): Promise<void> {
  const { url } = req.body as { url?: unknown };
  if (typeof url !== "string" || !url.trim()) {
    res.status(400).json({ error: "A job URL is required." });
    return;
  }

  try {
    if (!await isSafePublicHttpUrl(url, new Map())) {
      res.status(400).json({ error: "Enter a valid public HTTP or HTTPS job URL." });
      return;
    }

    const description = await fetchJobDescription(url);
    const jobDetails = await parseJobDescription(description);
    res.json(jobDetails);
  } catch (error) {
    logError(error);
    res.status(502).json({
      error: error instanceof Error ? error.message : "Failed to parse the job posting.",
    });
  }
}

function logError(err: any) {
  const msg = `${new Date().toISOString()} - ${err.stack || err}\n`;
  fs.appendFileSync(path.join(__dirname, "error.log"), msg);
  console.error(err);
}

let db: Database.Database;
let adminUserId: number;
try {
  db = new Database("career_track.db");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      login TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      is_active INTEGER NOT NULL DEFAULT 1,
      is_admin INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_access (
      owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      granted_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (owner_user_id, granted_user_id),
      CHECK (owner_user_id != granted_user_id)
    );
  `);

  let adminUser = db.prepare("SELECT id FROM users WHERE login = ?").get("appadmin") as { id: number } | undefined;
  if (!adminUser) {
    db.prepare(`
      INSERT INTO users (first_name, last_name, login, password_hash, email, is_active, is_admin)
      VALUES (?, ?, ?, ?, ?, 1, 1)
    `).run("App", "Admin", "appadmin", hashPassword("Password123"), "noreply@host.com");
    adminUser = db.prepare("SELECT id FROM users WHERE login = ?").get("appadmin") as { id: number } | undefined;
  }
  if (!adminUser) {
    throw new Error("Could not initialize the App Admin account.");
  }
  adminUserId = adminUser.id;
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());

  // Initialize database and handle migrations
  const tableInfo = db.prepare("PRAGMA table_info(applications)").all() as any[];

  if (tableInfo.length > 0) {
    const idColumn = tableInfo.find(c => c.name === 'id');
    if (idColumn && idColumn.type === 'INTEGER') {
      console.log("Migrating database: Changing ID from INTEGER to TEXT");
      // Backup data
      const data = db.prepare<[], LegacyApplicationRow>("SELECT * FROM applications").all();
      // Drop and recreate
      db.exec("DROP TABLE applications");
      db.exec(`
        CREATE TABLE applications (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id),
          company TEXT NOT NULL,
          position TEXT NOT NULL,
          status TEXT DEFAULT 'Applied',
          status_date TEXT,
          url TEXT,
          location TEXT,
          location_type TEXT,
          salary TEXT,
          salary_min INTEGER,
          salary_max INTEGER,
          desired_salary_min INTEGER,
          desired_salary_max INTEGER,
          notes TEXT,
          pdf_data TEXT,
          version INTEGER DEFAULT 0,
          is_deleted INTEGER DEFAULT 0,
          dirty INTEGER DEFAULT 0,
          updated_at INTEGER,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      // Restore data with string IDs
      const insert = db.prepare(`
        INSERT INTO applications (id, user_id, company, position, status, status_date, url, location, location_type, salary, salary_min, salary_max, desired_salary_min, desired_salary_max, notes, pdf_data, version, is_deleted, updated_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of data) {
        insert.run(
          String(row.id),
          adminUserId,
          row.company,
          row.position,
          row.status,
          row.status_date || row.applied_date || null,
          row.url,
          row.location,
          row.location_type || 'OnSite',
          row.salary,
          row.salary_min || null,
          row.salary_max || null,
          row.desired_salary_min || null,
          row.desired_salary_max || null,
          row.notes,
          row.pdf_data,
          row.version || 0,
          row.is_deleted || 0,
          row.updated_at || Date.now(),
          row.created_at
        );
      }
    } else {
      // Check for new columns and add them if they don't exist
      const columns = tableInfo.map(c => c.name);
      if (columns.includes('applied_date')) {
        console.log("Migrating database: Renaming applied_date to status_date");
        db.exec("ALTER TABLE applications RENAME COLUMN applied_date TO status_date;");
      }
      if (!columns.includes('location_type')) db.exec("ALTER TABLE applications ADD COLUMN location_type TEXT");
      if (!columns.includes('salary_min')) db.exec("ALTER TABLE applications ADD COLUMN salary_min INTEGER");
      if (!columns.includes('salary_max')) db.exec("ALTER TABLE applications ADD COLUMN salary_max INTEGER");
      if (!columns.includes('desired_salary_min')) db.exec("ALTER TABLE applications ADD COLUMN desired_salary_min INTEGER");
      if (!columns.includes('desired_salary_max')) db.exec("ALTER TABLE applications ADD COLUMN desired_salary_max INTEGER");
      if (!columns.includes('dirty')) db.exec("ALTER TABLE applications ADD COLUMN dirty INTEGER DEFAULT 0");
    }

    // Check for interviews table
    const interviewTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='interviews'").get();
    if (!interviewTable) {
      db.exec(`
        CREATE TABLE interviews (
          id TEXT PRIMARY KEY,
          application_id TEXT,
          date TEXT,
          time TEXT,
          type TEXT,
          duration INTEGER,
          notes TEXT,
          version INTEGER DEFAULT 0,
          updated_at INTEGER,
          created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
        )
      `);
    }
  } else {
    // Fresh install
    db.exec(`
      CREATE TABLE IF NOT EXISTS applications (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        company TEXT NOT NULL,
        position TEXT NOT NULL,
        status TEXT DEFAULT 'Applied',
        status_date TEXT,
        url TEXT,
        location TEXT,
        location_type TEXT,
        salary TEXT,
        salary_min INTEGER,
        salary_max INTEGER,
        desired_salary_min INTEGER,
        desired_salary_max INTEGER,
        notes TEXT,
        pdf_data TEXT,
        version INTEGER DEFAULT 0,
        is_deleted INTEGER DEFAULT 0,
        dirty INTEGER DEFAULT 0,
        updated_at INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS interviews (
        id TEXT PRIMARY KEY,
        application_id TEXT,
        date TEXT,
        time TEXT,
        type TEXT,
        duration INTEGER,
        notes TEXT,
        version INTEGER DEFAULT 0,
        updated_at INTEGER,
        created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000)
      )
    `);
  }

  const applicationColumns = db.prepare("PRAGMA table_info(applications)").all() as Array<{ name: string }>;
  if (!applicationColumns.some(column => column.name === "user_id")) {
    db.exec("ALTER TABLE applications ADD COLUMN user_id INTEGER REFERENCES users(id)");
  }
  db.prepare("UPDATE applications SET user_id = ? WHERE user_id IS NULL").run(adminUserId);
  db.exec("CREATE INDEX IF NOT EXISTS idx_applications_user_id ON applications(user_id)");

  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY,
      value INTEGER
    );
  
    INSERT OR IGNORE INTO sync_meta (key, value) VALUES ('table_version', 0);
  `);
} catch (err) {
  logError(err);
  process.exit(1);
}

function getNextVersion() {
  db.prepare("UPDATE sync_meta SET value = value + 1 WHERE key = 'table_version'").run();
  const row = db.prepare("SELECT value FROM sync_meta WHERE key = 'table_version'").get() as { value: number } | undefined;
  return row?.value ?? 1;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '10mb' }));

  /**
   * Authenticates active users and issues a hashed server-side session token.
   */
  app.post("/api/auth/login", (req, res) => {
    const login = typeof req.body.login === "string" ? req.body.login.trim() : "";
    const password = typeof req.body.password === "string" ? req.body.password : "";
    const user = db.prepare("SELECT * FROM users WHERE login = ?").get(login) as StoredUser | undefined;
    if (!user || !user.is_active || !verifyPassword(password, user.password_hash)) {
      res.status(401).json({ error: "Invalid login or password." });
      return;
    }

    const token = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + SESSION_TTL_MS;
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .run(createHash("sha256").update(token).digest("hex"), user.id, expiresAt);
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    );
    res.json({ user: toAuthenticatedUser(user), defaultOwnerId: adminUserId });
  });

  /**
   * Returns the current active session user or an unauthorized response.
   */
  app.get("/api/auth/me", (req, res) => {
    const user = getSessionUser(req);
    if (!user) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }
    res.json({ user, defaultOwnerId: adminUserId });
  });

  /**
   * Revokes the current session and removes its browser cookie.
   */
  app.post("/api/auth/logout", (req, res) => {
    const sessionCookie = req.headers.cookie
      ?.split(";")
      .map(cookie => cookie.trim())
      .find(cookie => cookie.startsWith(`${SESSION_COOKIE_NAME}=`))
      ?.slice(SESSION_COOKIE_NAME.length + 1);
    if (sessionCookie) {
      db.prepare("DELETE FROM sessions WHERE token_hash = ?")
        .run(createHash("sha256").update(sessionCookie).digest("hex"));
    }
    res.setHeader(
      "Set-Cookie",
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
    );
    res.json({ success: true });
  });

  app.use("/api", requireAuthentication);

  /**
   * Updates the authenticated user's profile and login, and optionally their
   * password. Password changes require the current password.
   */
  app.patch("/api/account", (req, res) => {
    const user = res.locals.user as AuthenticatedUser;
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as {
      first_name?: unknown;
      last_name?: unknown;
      email?: unknown;
      login?: unknown;
      current_password?: unknown;
      new_password?: unknown;
    };
    if (
      typeof body.first_name !== "string" || !body.first_name.trim() ||
      typeof body.last_name !== "string" || !body.last_name.trim() ||
      typeof body.login !== "string" || !body.login.trim() ||
      typeof body.email !== "string" || !body.email.trim() || !body.email.includes("@") ||
      (body.current_password !== undefined && typeof body.current_password !== "string") ||
      (body.new_password !== undefined && typeof body.new_password !== "string")
    ) {
      res.status(400).json({ error: "Provide a first name, last name, and valid email address." });
      return;
    }

    const newPassword = body.new_password;
    const currentPassword = body.current_password;
    let passwordHash: string | null = null;
    if (typeof newPassword === "string" && newPassword.length > 0) {
      if (newPassword.length < 8 || typeof currentPassword !== "string" || !currentPassword) {
        res.status(400).json({ error: "Enter your current password and a new password of at least 8 characters." });
        return;
      }

      const storedUser = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(user.id) as
        { password_hash: string } | undefined;
      if (!storedUser || !verifyPassword(currentPassword, storedUser.password_hash)) {
        res.status(400).json({ error: "Current password is incorrect." });
        return;
      }
      passwordHash = hashPassword(newPassword);
    }

    const firstName = body.first_name.trim();
    const lastName = body.last_name.trim();
    const login = body.login.trim();
    const email = body.email.trim();
    const duplicate = db.prepare(
      "SELECT id FROM users WHERE (login = ? OR lower(email) = lower(?)) AND id != ?",
    ).get(login, email, user.id);
    if (duplicate) {
      res.status(409).json({ error: "That login or email address is already in use." });
      return;
    }

    if (passwordHash) {
      db.prepare(`
        UPDATE users
        SET first_name = ?, last_name = ?, login = ?, email = ?, password_hash = ?
        WHERE id = ?
      `).run(firstName, lastName, login, email, passwordHash, user.id);
    } else {
      db.prepare(`
        UPDATE users
        SET first_name = ?, last_name = ?, login = ?, email = ?
        WHERE id = ?
      `).run(firstName, lastName, login, email, user.id);
    }

    const updatedUser = db.prepare(`
      SELECT id, first_name, last_name, login, email, is_active, is_admin
      FROM users WHERE id = ?
    `).get(user.id) as UserRecord | undefined;
    if (!updatedUser) {
      res.status(404).json({ error: "User account not found." });
      return;
    }
    res.json({ user: toAuthenticatedUser(updatedUser) });
  });

  /**
   * Lists active users who can be granted access and the current user's grants.
   */
  app.get("/api/access", (req, res) => {
    const user = res.locals.user as AuthenticatedUser;
    const users = db.prepare(`
      SELECT id, first_name, last_name, login, email, is_active, is_admin
      FROM users
      WHERE is_active = 1 AND id != ?
      ORDER BY last_name, first_name
    `).all(user.id) as UserRecord[];
    const grants = db.prepare("SELECT granted_user_id FROM user_access WHERE owner_user_id = ?")
      .all(user.id) as Array<{ granted_user_id: number }>;
    res.json({ users: users.map(toAuthenticatedUser), grantedUserIds: grants.map(grant => grant.granted_user_id) });
  });

  /**
   * Replaces the current user's list of users granted access to their apps.
   */
  app.put("/api/access", (req, res) => {
    const user = res.locals.user as AuthenticatedUser;
    const { userIds } = req.body as { userIds?: unknown };
    if (!Array.isArray(userIds) || userIds.some(id => !Number.isInteger(id) || id === user.id)) {
      res.status(400).json({ error: "Choose valid users to grant access to." });
      return;
    }
    const uniqueIds = [...new Set(userIds as number[])];
    const activeUsers = db.prepare(`
      SELECT id FROM users WHERE is_active = 1 AND id IN (${uniqueIds.length ? uniqueIds.map(() => "?").join(",") : "NULL"})
    `).all(...uniqueIds) as Array<{ id: number }>;
    if (activeUsers.length !== uniqueIds.length) {
      res.status(400).json({ error: "Access can only be granted to active users." });
      return;
    }

    const updateGrants = db.transaction((ids: number[]) => {
      db.prepare("DELETE FROM user_access WHERE owner_user_id = ?").run(user.id);
      const insert = db.prepare("INSERT INTO user_access (owner_user_id, granted_user_id) VALUES (?, ?)");
      for (const id of ids) insert.run(user.id, id);
    });
    updateGrants(uniqueIds);
    res.json({ success: true });
  });

  /**
   * Lists application owners accessible to the current user, including themself.
   */
  app.get("/api/access/owners", (req, res) => {
    const user = res.locals.user as AuthenticatedUser;
    const ownerIds = getAccessibleOwnerIds(user.id);
    const owners = db.prepare(`
      SELECT id, first_name, last_name
      FROM users
      WHERE is_active = 1 AND id IN (${ownerIds.map(() => "?").join(",")})
      ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END, last_name, first_name
    `).all(...ownerIds, user.id);
    res.json(owners);
  });

  /**
   * Lists account records for administrators without returning password hashes.
   */
  app.get("/api/users", (req, res) => {
    const user = res.locals.user as AuthenticatedUser;
    if (!user.is_admin) {
      res.status(403).json({ error: "Administrator access required." });
      return;
    }
    const users = db.prepare(`
      SELECT id, first_name, last_name, login, email, is_active, is_admin
      FROM users
      ORDER BY last_name, first_name
    `).all() as UserRecord[];
    res.json(users.map(toAuthenticatedUser));
  });

  /**
   * Creates an account with the requested role; only administrators may add users.
   */
  app.post("/api/users", (req, res) => {
    const currentUser = res.locals.user as AuthenticatedUser;
    if (!currentUser.is_admin) {
      res.status(403).json({ error: "Administrator access required." });
      return;
    }

    const { first_name, last_name, login, email, password, is_active, is_admin } = req.body;
    if (
      typeof first_name !== "string" || !first_name.trim() ||
      typeof last_name !== "string" || !last_name.trim() ||
      typeof login !== "string" || !login.trim() ||
      typeof email !== "string" || !email.trim() || !email.includes("@") ||
      typeof password !== "string" || password.length < 8 ||
      typeof is_active !== "boolean" ||
      (is_admin !== undefined && typeof is_admin !== "boolean")
    ) {
      res.status(400).json({ error: "Provide all required account fields and a password of at least 8 characters." });
      return;
    }

    const existing = db.prepare("SELECT id FROM users WHERE login = ? OR email = ?")
      .get(login.trim(), email.trim());
    if (existing) {
      res.status(409).json({ error: "That login or email is already in use." });
      return;
    }

    const result = db.prepare(`
      INSERT INTO users (first_name, last_name, login, password_hash, email, is_active, is_admin)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      first_name.trim(),
      last_name.trim(),
      login.trim(),
      hashPassword(password),
      email.trim(),
      is_active ? 1 : 0,
      is_admin ? 1 : 0,
    );
    const createdUser = db.prepare(`
      SELECT id, first_name, last_name, login, email, is_active, is_admin
      FROM users WHERE id = ?
    `).get(Number(result.lastInsertRowid)) as UserRecord;
    res.status(201).json(toAuthenticatedUser(createdUser));
  });

  /**
   * Changes a user's active state or admin role and revokes sessions on deactivation.
   */
  app.patch("/api/users/:id", (req, res) => {
    const currentUser = res.locals.user as AuthenticatedUser;
    if (!currentUser.is_admin) {
      res.status(403).json({ error: "Administrator access required." });
      return;
    }
    const id = Number(req.params.id);
    const { is_active, is_admin } = req.body as { is_active?: unknown; is_admin?: unknown };
    if (
      !Number.isInteger(id) ||
      (is_active !== undefined && typeof is_active !== "boolean") ||
      (is_admin !== undefined && typeof is_admin !== "boolean") ||
      (is_active === undefined && is_admin === undefined)
    ) {
      res.status(400).json({ error: "A valid user state change is required." });
      return;
    }
    if (id === currentUser.id && (is_active === false || is_admin === false)) {
      res.status(400).json({ error: "You cannot deactivate or demote your own account." });
      return;
    }

    const targetUser = db.prepare("SELECT id, is_active, is_admin FROM users WHERE id = ?").get(id) as
      { id: number; is_active: number; is_admin: number } | undefined;
    if (!targetUser) {
      res.status(404).json({ error: "User not found." });
      return;
    }
    const nextIsActive = is_active ?? Boolean(targetUser.is_active);
    const nextIsAdmin = is_admin ?? Boolean(targetUser.is_admin);
    if ((!nextIsActive || !nextIsAdmin) && targetUser.is_admin && targetUser.is_active) {
      const activeAdmins = db.prepare("SELECT COUNT(*) AS count FROM users WHERE is_admin = 1 AND is_active = 1")
        .get() as { count: number };
      if (activeAdmins.count <= 1) {
        res.status(409).json({ error: "At least one active administrator must remain." });
        return;
      }
    }

    db.prepare("UPDATE users SET is_active = ?, is_admin = ? WHERE id = ?")
      .run(nextIsActive ? 1 : 0, nextIsAdmin ? 1 : 0, id);
    if (!nextIsActive) {
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
      db.prepare("DELETE FROM user_access WHERE granted_user_id = ?").run(id);
    }
    res.json({ success: true });
  });

  app.post("/api/parse-job", handleParseJobRequest);

  /**
   * Accepts client changes in batches, logs new server inserts, and returns
   * server changes newer than the client's last synchronization version.
   */
  app.post("/api/sync", (req, res) => {
    const { last_sync_version, changes, interview_changes } = req.body;
    const syncVer = Number(last_sync_version) || 0;
    const user = res.locals.user as AuthenticatedUser;
    const accessibleOwnerIds = getAccessibleOwnerIds(user.id);
    const newApplicationsFromClient: ApplicationLogEntry[] = [];

    // 1. Process incoming changes from client
    if (changes && Array.isArray(changes)) {
      for (const item of changes) {
        const ownerId = item.user_id;
        if (!Number.isInteger(ownerId) || !accessibleOwnerIds.includes(ownerId)) {
          res.status(403).json({ error: "You cannot sync applications for that owner." });
          return;
        }
        const serverItem = db.prepare("SELECT user_id FROM applications WHERE id = ?").get(item.id) as
          { user_id: number } | undefined;
        if (serverItem && serverItem.user_id !== ownerId) {
          res.status(403).json({ error: "Application ownership cannot be changed." });
          return;
        }
      }

      const insertOrUpdate = db.prepare(`
        INSERT INTO applications (id, user_id, company, position, status, status_date, url, location, location_type, salary, salary_min, salary_max, desired_salary_min, desired_salary_max, notes, pdf_data, version, is_deleted, dirty, updated_at)
        VALUES (@id, @user_id, @company, @position, @status, @status_date, @url, @location, @location_type, @salary, @salary_min, @salary_max, @desired_salary_min, @desired_salary_max, @notes, @pdf_data, @version, @is_deleted, @dirty, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          user_id = excluded.user_id,
          company = excluded.company,
          position = excluded.position,
          status = excluded.status,
          status_date = excluded.status_date,
          url = excluded.url,
          location = excluded.location,
          location_type = excluded.location_type,
          salary = excluded.salary,
          salary_min = excluded.salary_min,
          salary_max = excluded.salary_max,
          desired_salary_min = excluded.desired_salary_min,
          desired_salary_max = excluded.desired_salary_max,
          notes = excluded.notes,
          pdf_data = excluded.pdf_data,
          version = excluded.version,
          is_deleted = excluded.is_deleted,
          dirty = 0,
          updated_at = excluded.updated_at
        WHERE excluded.updated_at > applications.updated_at OR applications.updated_at IS NULL
      `);

      const transaction = db.transaction((items) => {
        const metaRow = db.prepare("SELECT value FROM sync_meta WHERE key = 'table_version'").get() as { value: number } | undefined;
        let maxVer = metaRow?.value ?? 0;

        for (const item of items) {
          const serverItem = db.prepare("SELECT updated_at FROM applications WHERE id = ?").get(item.id) as { updated_at: number } | undefined;

          if (!serverItem || (item.updated_at && (!serverItem.updated_at || item.updated_at > serverItem.updated_at))) {
            maxVer++;
            if (!serverItem) {
              newApplicationsFromClient.push({
                company: item.company,
                position: item.position,
                status: item.status || 'Applied',
                locationType: item.location_type || 'OnSite',
              });
            }
            insertOrUpdate.run({
              id: item.id,
              user_id: item.user_id,
              company: item.company,
              position: item.position,
              status: item.status || 'Applied',
              status_date: item.status_date || null,
              url: item.url || null,
              location: item.location || null,
              location_type: item.location_type || 'OnSite',
              salary: item.salary || null,
              salary_min: item.salary_min ?? null,
              salary_max: item.salary_max ?? null,
              desired_salary_min: item.desired_salary_min ?? null,
              desired_salary_max: item.desired_salary_max ?? null,
              notes: item.notes || null,
              pdf_data: item.pdf_data || null,
              version: maxVer,
              is_deleted: item.is_deleted ? 1 : 0,
              dirty: 0,
              updated_at: item.updated_at || Date.now()
            });
          }
        }
        db.prepare("UPDATE sync_meta SET value = ? WHERE key = 'table_version'").run(maxVer);
      });

      transaction(changes);
      if (changes.length > 0) {
        logClientApplicationAdditions(newApplicationsFromClient);
      }
    }

    if (interview_changes && Array.isArray(interview_changes)) {
      for (const item of interview_changes) {
        const parent = db.prepare("SELECT user_id FROM applications WHERE id = ?").get(item.application_id) as
          { user_id: number } | undefined;
        if (!parent || !accessibleOwnerIds.includes(parent.user_id)) {
          res.status(403).json({ error: "You cannot sync interviews for that application." });
          return;
        }
        const serverInterview = db.prepare("SELECT application_id FROM interviews WHERE id = ?").get(item.id) as
          { application_id: string } | undefined;
        if (serverInterview && serverInterview.application_id !== item.application_id) {
          res.status(403).json({ error: "Interview ownership cannot be changed." });
          return;
        }
      }

      const insertOrUpdateInterview = db.prepare(`
        INSERT INTO interviews (id, application_id, date, time, type, duration, notes, version, updated_at)
        VALUES (@id, @application_id, @date, @time, @type, @duration, @notes, @version, @updated_at)
        ON CONFLICT(id) DO UPDATE SET
          application_id = excluded.application_id,
          date = excluded.date,
          time = excluded.time,
          type = excluded.type,
          duration = excluded.duration,
          notes = excluded.notes,
          version = excluded.version,
          updated_at = excluded.updated_at
        WHERE excluded.updated_at > interviews.updated_at OR interviews.updated_at IS NULL
      `);

      const transaction = db.transaction((items) => {
        const metaRow = db.prepare("SELECT value FROM sync_meta WHERE key = 'table_version'").get() as { value: number } | undefined;
        let maxVer = metaRow?.value ?? 0;

        for (const item of items) {
          const serverItem = db.prepare("SELECT updated_at FROM interviews WHERE id = ?").get(item.id) as { updated_at: number } | undefined;

          if (!serverItem || (item.updated_at && (!serverItem.updated_at || item.updated_at > serverItem.updated_at))) {
            maxVer++;
            insertOrUpdateInterview.run({
              id: item.id,
              application_id: item.application_id,
              date: item.date,
              time: item.time,
              type: item.type,
              duration: item.duration ?? 0,
              notes: item.notes || null,
              version: maxVer,
              updated_at: item.updated_at || Date.now()
            });
          }
        }
        db.prepare("UPDATE sync_meta SET value = ? WHERE key = 'table_version'").run(maxVer);
      });

      transaction(interview_changes);
    }

    // 2. Get changes for client
    const metaRow = db.prepare("SELECT value FROM sync_meta WHERE key = 'table_version'").get() as { value: number } | undefined;
    const serverVersion = metaRow?.value ?? 0;
    const ownerPlaceholders = accessibleOwnerIds.map(() => "?").join(",");
    const serverChanges = db.prepare(`
      SELECT * FROM applications
      WHERE version > ? AND user_id IN (${ownerPlaceholders})
    `).all(syncVer, ...accessibleOwnerIds);
    const serverInterviewChanges = db.prepare(`
      SELECT * FROM interviews
      WHERE version > ? AND application_id IN (
        SELECT id FROM applications WHERE user_id IN (${ownerPlaceholders})
      )
    `).all(syncVer, ...accessibleOwnerIds);
    const dirtyIds = db.prepare(`
      SELECT id FROM applications
      WHERE dirty = 1 AND is_deleted = 0 AND user_id IN (${ownerPlaceholders})
    `).all(...accessibleOwnerIds) as { id: string }[];

    res.json({
      server_version: serverVersion,
      changes: serverChanges,
      interview_changes: serverInterviewChanges,
      dirty_ids: dirtyIds.map(row => row.id)
    });
  });

  // Fetch job description PDF endpoint using puppeteer
  app.post("/api/fetch-pdf", async (req, res) => {
    const { url } = req.body;
    if (!url) {
      return res.status(400).json({ error: "URL is required" });
    }

    let browser;
    let tempFilePath = "";

    try {
      const tempDir = os.tmpdir();
      const uniqueName = `job-${Date.now()}-${Math.random().toString(36).substring(2, 9)}.pdf`;
      tempFilePath = path.join(tempDir, uniqueName);

      browser = await puppeteer.launch({
        headless: true,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });

      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 800 });
      
      // Navigate to the job URL
      await page.goto(url, { waitUntil: "networkidle2", timeout: 30000 });

      if (isBuiltinHost(url) || isBuiltinHost(page.url())) {
        await expandBuiltinJobDescription(page);
      }

      // Generate PDF
      await page.pdf({
        path: tempFilePath,
        format: "A4",
        printBackground: true,
        margin: { top: "20px", bottom: "20px", left: "20px", right: "20px" },
      });

      await browser.close();
      browser = null;

      // Read the generated PDF from the temp file
      const pdfBuffer = fs.readFileSync(tempFilePath);

      // Send PDF to the client
      res.contentType("application/pdf");
      res.send(pdfBuffer);
    } catch (err: any) {
      logError(err);
      res.status(500).json({ error: err.message || "Failed to generate PDF from URL" });
    } finally {
      if (browser) {
        try {
          await browser.close();
        } catch (e) {
          logError(e);
        }
      }
      if (tempFilePath && fs.existsSync(tempFilePath)) {
        try {
          fs.unlinkSync(tempFilePath);
        } catch (e) {
          logError(e);
        }
      }
    }
  });

  /**
   * Pushes one application from the client and logs it when it creates a new
   * server record.
   */
  app.post("/api/applications/:id/push", (req, res) => {
    const { id } = req.params;
    const app = req.body;
    const user = res.locals.user as AuthenticatedUser;
    const ownerId = Number(app.user_id);
    if (!Number.isInteger(ownerId) || !canAccessOwner(user.id, ownerId)) {
      res.status(403).json({ error: "You cannot access applications for that owner." });
      return;
    }
    const existingApplication = db.prepare("SELECT id, user_id FROM applications WHERE id = ?").get(id) as
      { id: string; user_id: number } | undefined;
    if (existingApplication && existingApplication.user_id !== ownerId) {
      res.status(403).json({ error: "Application ownership cannot be changed." });
      return;
    }
    const version = getNextVersion();
    const now = Date.now();

    db.prepare(`
      INSERT INTO applications (id, user_id, company, position, status, status_date, url, location, location_type, salary, salary_min, salary_max, desired_salary_min, desired_salary_max, notes, pdf_data, version, is_deleted, dirty, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        user_id = excluded.user_id,
        company = excluded.company,
        position = excluded.position,
        status = excluded.status,
        status_date = excluded.status_date,
        url = excluded.url,
        location = excluded.location,
        location_type = excluded.location_type,
        salary = excluded.salary,
        salary_min = excluded.salary_min,
        salary_max = excluded.salary_max,
        desired_salary_min = excluded.desired_salary_min,
        desired_salary_max = excluded.desired_salary_max,
        notes = excluded.notes,
        pdf_data = excluded.pdf_data,
        version = excluded.version,
        is_deleted = excluded.is_deleted,
        dirty = 0,
        updated_at = excluded.updated_at
    `).run(
      id,
      ownerId,
      app.company,
      app.position,
      app.status || 'Applied',
      app.status_date || null,
      app.url || null,
      app.location || null,
      app.location_type || 'OnSite',
      app.salary || null,
      app.salary_min ?? null,
      app.salary_max ?? null,
      app.desired_salary_min ?? null,
      app.desired_salary_max ?? null,
      app.notes || null,
      app.pdf_data || null,
      version,
      app.is_deleted ? 1 : 0,
      0,
      now
    );

    if (!existingApplication) {
      logClientApplicationAdditions([{
        company: app.company,
        position: app.position,
        status: app.status || 'Applied',
        locationType: app.location_type || 'OnSite',
      }]);
    }

    res.json({ success: true, id });
  });

  // Get individual application endpoint
  app.get("/api/applications/:id/get", (req, res) => {
    const { id } = req.params;
    const user = res.locals.user as AuthenticatedUser;
    const app = db.prepare("SELECT * FROM applications WHERE id = ?").get(id) as any;
    if (!app) {
      return res.status(404).json({ error: 'Application not found' });
    }
    if (!canAccessOwner(user.id, app.user_id)) {
      return res.status(403).json({ error: "You cannot access applications for that owner." });
    }
    const interviews = db.prepare("SELECT * FROM interviews WHERE application_id = ? ORDER BY date ASC, time ASC").all(id);
    res.json({ ...app, interviews });
  });

  app.get("/api/applications/snapshot", (_req, res) => {
    const user = res.locals.user as AuthenticatedUser;
    const ownerIds = getAccessibleOwnerIds(user.id);
    const ownerPlaceholders = ownerIds.map(() => "?").join(",");
    const metaRow = db.prepare("SELECT value FROM sync_meta WHERE key = 'table_version'").get() as { value: number } | undefined;
    const applications = db.prepare(`
      SELECT * FROM applications
      WHERE is_deleted = 0 AND user_id IN (${ownerPlaceholders})
    `).all(...ownerIds);
    const interviews = db.prepare(`
      SELECT * FROM interviews
      WHERE application_id IN (
        SELECT id FROM applications WHERE user_id IN (${ownerPlaceholders})
      )
    `).all(...ownerIds);

    res.json({
      server_version: metaRow?.value ?? 0,
      applications,
      interviews,
    });
  });

  // Legacy API Routes
  app.get("/api/applications", (req, res) => {
    const user = res.locals.user as AuthenticatedUser;
    const ownerId = req.query.owner_id === undefined ? undefined : Number(req.query.owner_id);
    if (ownerId !== undefined && (!Number.isInteger(ownerId) || !canAccessOwner(user.id, ownerId))) {
      res.status(403).json({ error: "You cannot access applications for that owner." });
      return;
    }
    const ownerIds = ownerId === undefined ? getAccessibleOwnerIds(user.id) : [ownerId];
    const ownerPlaceholders = ownerIds.map(() => "?").join(",");
    const apps = db.prepare(`
      SELECT * FROM applications
      WHERE is_deleted = 0 AND user_id IN (${ownerPlaceholders})
      ORDER BY created_at DESC
    `).all(...ownerIds) as any[];
    // Include interviews for each application
    const appsWithInterviews = apps.map(app => ({
      ...app,
      interviews: db.prepare("SELECT * FROM interviews WHERE application_id = ? ORDER BY date ASC, time ASC").all(app.id)
    }));
    res.json(appsWithInterviews);
  });

  app.post("/api/applications", (req, res) => {
    const user = res.locals.user as AuthenticatedUser;
    const {
      id, user_id, company, position, status, status_date, url, location, location_type,
      salary, salary_min, salary_max, desired_salary_min, desired_salary_max,
      notes, pdf_data
    } = req.body;
    const ownerId = Number(user_id ?? user.id);
    if (!Number.isInteger(ownerId) || !canAccessOwner(user.id, ownerId)) {
      res.status(403).json({ error: "You cannot add applications for that owner." });
      return;
    }
    const version = getNextVersion();
    const now = Date.now();
    const appId = id || Math.random().toString(36).substring(2, 15);

    db.prepare(`
      INSERT INTO applications (
        id, user_id, company, position, status, status_date, url, location, location_type,
        salary, salary_min, salary_max, desired_salary_min, desired_salary_max, 
        notes, pdf_data, version, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      appId, ownerId, company, position, status || 'Applied', status_date, url, location, location_type || 'OnSite',
      salary, salary_min || null, salary_max || null, desired_salary_min || null, desired_salary_max || null,
      notes, pdf_data, version, now
    );

    const newApp = db.prepare("SELECT * FROM applications WHERE id = ?").get(appId);
    res.status(201).json(newApp);
  });

  app.put("/api/applications/:id", (req, res) => {
    const { id } = req.params;
    const user = res.locals.user as AuthenticatedUser;
    const existing = db.prepare("SELECT user_id FROM applications WHERE id = ?").get(id) as
      { user_id: number } | undefined;
    if (!existing) {
      res.status(404).json({ error: "Application not found." });
      return;
    }
    if (!canAccessOwner(user.id, existing.user_id)) {
      res.status(403).json({ error: "You cannot update applications for that owner." });
      return;
    }
    const {
      company, position, status, status_date, url, location, location_type,
      salary, salary_min, salary_max, desired_salary_min, desired_salary_max,
      notes, pdf_data
    } = req.body;
    const version = getNextVersion();
    const now = Date.now();

    db.prepare(`
      UPDATE applications 
      SET company = ?, position = ?, status = ?, status_date = ?, url = ?, location = ?, location_type = ?, 
          salary = ?, salary_min = ?, salary_max = ?, desired_salary_min = ?, desired_salary_max = ?, 
          notes = ?, pdf_data = ?, version = ?, updated_at = ?
      WHERE id = ?
    `).run(
      company, position, status, status_date, url, location, location_type || 'OnSite',
      salary, salary_min || null, salary_max || null, desired_salary_min || null, desired_salary_max || null,
      notes, pdf_data, version, now, id
    );

    const updatedApp = db.prepare("SELECT * FROM applications WHERE id = ?").get(id);
    res.json(updatedApp);
  });

  app.delete("/api/applications/:id", (req, res) => {
    const { id } = req.params;
    const user = res.locals.user as AuthenticatedUser;
    const existing = db.prepare("SELECT user_id FROM applications WHERE id = ?").get(id) as
      { user_id: number } | undefined;
    if (!existing) {
      return res.status(404).json({ error: "Application not found." });
    }
    if (!canAccessOwner(user.id, existing.user_id)) {
      return res.status(403).json({ error: "You cannot delete applications for that owner." });
    }
    const version = getNextVersion();
    const now = Date.now();

    db.prepare("UPDATE applications SET is_deleted = 1, version = ?, updated_at = ? WHERE id = ?").run(version, now, id);
    res.status(204).send();
  });

  // Interview routes
  app.post("/api/interviews", (req, res) => {
    const { id, application_id, date, time, type, duration, notes } = req.body;
    const user = res.locals.user as AuthenticatedUser;
    const parent = db.prepare("SELECT user_id FROM applications WHERE id = ?").get(application_id) as
      { user_id: number } | undefined;
    if (!parent || !canAccessOwner(user.id, parent.user_id)) {
      res.status(403).json({ error: "You cannot add interviews for that application." });
      return;
    }
    const version = getNextVersion();
    const now = Date.now();
    const interviewId = id || Math.random().toString(36).substring(2, 15);

    db.prepare(`
      INSERT INTO interviews (id, application_id, date, time, type, duration, notes, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(interviewId, application_id, date, time, type, duration, notes, version, now);

    const newInterview = db.prepare("SELECT * FROM interviews WHERE id = ?").get(interviewId);
    res.status(201).json(newInterview);
  });

  app.put("/api/interviews/:id", (req, res) => {
    const { id } = req.params;
    const user = res.locals.user as AuthenticatedUser;
    const existing = db.prepare("SELECT application_id FROM interviews WHERE id = ?").get(id) as
      { application_id: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: "Interview not found." });
      return;
    }
    const parent = db.prepare("SELECT user_id FROM applications WHERE id = ?").get(existing.application_id) as
      { user_id: number } | undefined;
    if (!parent || !canAccessOwner(user.id, parent.user_id)) {
      res.status(403).json({ error: "You cannot update interviews for that application." });
      return;
    }
    const { date, time, type, duration, notes } = req.body;
    const version = getNextVersion();
    const now = Date.now();

    db.prepare(`
      UPDATE interviews 
      SET date = ?, time = ?, type = ?, duration = ?, notes = ?, version = ?, updated_at = ?
      WHERE id = ?
    `).run(date, time, type, duration, notes, version, now, id);

    const updatedInterview = db.prepare("SELECT * FROM interviews WHERE id = ?").get(id);
    res.json(updatedInterview);
  });

  app.delete("/api/interviews/:id", (req, res) => {
    const { id } = req.params;
    const user = res.locals.user as AuthenticatedUser;
    const existing = db.prepare("SELECT application_id FROM interviews WHERE id = ?").get(id) as
      { application_id: string } | undefined;
    if (!existing) {
      return res.status(404).json({ error: "Interview not found." });
    }
    const parent = db.prepare("SELECT user_id FROM applications WHERE id = ?").get(existing.application_id) as
      { user_id: number } | undefined;
    if (!parent || !canAccessOwner(user.id, parent.user_id)) {
      return res.status(403).json({ error: "You cannot delete interviews for that application." });
    }
    db.prepare("DELETE FROM interviews WHERE id = ?").run(id);
    res.status(204).send();
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, "dist")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(__dirname, "dist", "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
