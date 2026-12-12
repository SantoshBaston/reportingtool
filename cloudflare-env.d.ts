declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    BUCKET?: R2Bucket;
    MICROSOFT_CLIENT_ID?: string;
    MICROSOFT_CLIENT_SECRET?: string;
    MICROSOFT_TENANT_ID?: string;
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
    MAIL_TOKEN_ENCRYPTION_KEY?: string;
    APP_ORIGIN?: string;
    BOOTSTRAP_OWNER_EMAIL?: string;
    EMAIL_LOGIN_CODES_REQUIRED?: string;
    EMAIL_LOGIN_HMAC_KEY?: string;
    NOTIFICATION_MS_TENANT_ID?: string;
    NOTIFICATION_MS_CLIENT_ID?: string;
    NOTIFICATION_MS_CLIENT_SECRET?: string;
    NOTIFICATION_FROM_EMAIL?: string;
  }
}
