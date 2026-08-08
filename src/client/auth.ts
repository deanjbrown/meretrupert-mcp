import axios from "axios";
import { LoginResponseSchema } from "../types/api";
import { DEFAULT_BASE_URL, TOKEN_EXPIRY_SKEW_MS } from "../lib/constants";

interface TokenEntry {
  accessToken: string;
  /** Epoch ms after which the token should be treated as expired. */
  expiresAt: number;
}

/**
 * Meet Rupert has no API-key / service-token auth, so this server logs in as a
 * real user via POST /api/login/local, caches the short-lived JWT, and
 * re-authenticates when it nears expiry (or when the API client hits a 401 and
 * calls {@link forceReauth}). Since we hold the password we simply re-login
 * rather than juggle the httpOnly refresh cookie.
 */
export class AuthManager {
  private readonly email: string;
  private readonly password: string;
  private readonly baseUrl: string;
  private readonly configuredOrgId?: string;

  private token: TokenEntry | null = null;
  private resolvedOrgId: string | null = null;

  constructor() {
    const email = process.env.MEETRUPERT_EMAIL;
    const password = process.env.MEETRUPERT_PASSWORD;

    if (!email || !password) {
      throw new Error(
        "Missing required env vars: MEETRUPERT_EMAIL and MEETRUPERT_PASSWORD",
      );
    }

    this.email = email;
    this.password = password;
    this.baseUrl = (process.env.MEETRUPERT_BASE_URL ?? DEFAULT_BASE_URL).replace(
      /\/+$/,
      "",
    );
    this.configuredOrgId = process.env.MEETRUPERT_ORG_ID || undefined;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** Force the next token request to re-login (called after a 401). */
  forceReauth(): void {
    this.token = null;
  }

  private isExpired(entry: TokenEntry): boolean {
    return Date.now() >= entry.expiresAt - TOKEN_EXPIRY_SKEW_MS;
  }

  /** Decode a JWT's `exp` (seconds) into epoch ms; fall back to +14 min. */
  private readExpiry(token: string): number {
    const fallback = Date.now() + 14 * 60 * 1000;
    const parts = token.split(".");
    if (parts.length !== 3) return fallback;
    try {
      const payload = JSON.parse(
        Buffer.from(parts[1], "base64url").toString("utf-8"),
      ) as { exp?: number };
      return typeof payload.exp === "number" ? payload.exp * 1000 : fallback;
    } catch {
      return fallback;
    }
  }

  private async login(): Promise<string> {
    let response;
    try {
      response = await axios.post(
        `${this.baseUrl}/login/local`,
        { email: this.email, password: this.password },
        { headers: { "Content-Type": "application/json" } },
      );
    } catch (err: unknown) {
      if (axios.isAxiosError(err) && err.response) {
        const message =
          (err.response.data as { message?: string })?.message ??
          `HTTP ${err.response.status}`;
        throw new Error(`Login failed: ${message}`);
      }
      throw new Error(
        `Login request to ${this.baseUrl}/login/local failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const parsed = LoginResponseSchema.safeParse(response.data);
    if (!parsed.success) {
      throw new Error("Login response did not contain an accessToken");
    }

    const { accessToken, user } = parsed.data;
    this.token = { accessToken, expiresAt: this.readExpiry(accessToken) };
    if (user.organisationId) this.resolvedOrgId = user.organisationId;

    return accessToken;
  }

  private async getToken(): Promise<string> {
    if (this.token && !this.isExpired(this.token)) return this.token.accessToken;
    return this.login();
  }

  async getHeaders(): Promise<Record<string, string>> {
    const token = await this.getToken();
    return { Authorization: `Bearer ${token}` };
  }

  /**
   * Resolve the organisation the tools operate on:
   *   explicit override → MEETRUPERT_ORG_ID → the logged-in user's org.
   * Ensures a login has happened so the user's org is known.
   */
  async resolveOrgId(override?: string): Promise<string> {
    if (override) return override;
    if (this.configuredOrgId) return this.configuredOrgId;
    await this.getToken(); // populates resolvedOrgId from the login payload
    if (!this.resolvedOrgId) {
      throw new Error(
        "Could not determine an organisation. The logged-in user has no organisationId — set MEETRUPERT_ORG_ID.",
      );
    }
    return this.resolvedOrgId;
  }
}
