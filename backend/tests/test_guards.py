from hh_relay.guards import RateLimiter, find_secrets


def test_aws_key_detected():
    assert find_secrets("key AKIAABCDEFGHIJKLMNOP") == ["aws_key"]


def test_private_key_detected():
    assert find_secrets("-----BEGIN RSA PRIVATE KEY-----") == ["private_key"]


def test_openai_style_detected():
    assert find_secrets("token sk-" + "a" * 20) == ["openai_style"]


def test_github_token_detected():
    assert find_secrets("ghp_" + "a" * 36) == ["github_token"]


def test_slack_token_detected():
    assert find_secrets("xoxb-1234567890") == ["slack_token"]


def test_env_secret_detected():
    assert find_secrets("DATABASE_PASSWORD=hunter2hunter2") == ["env_secret"]


def test_normal_api_text_is_clean():
    assert find_secrets("GET /api/recommendations?limit=10") == []


def test_21st_send_in_an_hour_is_limited(clock):
    rl = RateLimiter(per_hour=20, now=clock)
    for _ in range(20):
        assert rl.hit("p")[0] is True
    ok, retry = rl.hit("p")
    assert ok is False and retry is not None
    clock.advance(3601)
    assert rl.hit("p")[0] is True


def test_env_secret_variants():
    assert find_secrets("export API_KEY=abcd1234efgh5678") == ["env_secret"]
    assert find_secrets("db_password = hunter2hunter2") == ["env_secret"]
    assert find_secrets("SECRET_TOKEN: abcd1234efgh5678") == ["env_secret"]
    assert find_secrets("notes\r\nAPI_KEY=abcd1234efgh5678\r\nmore") == ["env_secret"]


def test_real_secrets_without_digits_are_still_caught():
    for text in [
        "PASSWORD=correcthorsebatterystaple",
        "JWT_SECRET=my-very-long-secret-string",
        "DB_PASSWORD=P@ssw0rd!2024xyz",
        '"apiKey": "abc123def456ghi789jkl",',
        'const API_KEY = "abc123def456ghi789";',
        "API_KEY=abcd1234efgh5678 # prod",
    ]:
        assert find_secrets(text) == ["env_secret"], text


def test_code_that_names_a_key_is_not_flagged():
    # Handoffs quote code; naming a key is not leaking one.
    for text in [
        '    token = request.headers.get("Authorization")',
        "  apiKey: process.env.OPENAI_API_KEY,",
        "token_hash = hashlib.sha256(token.encode()).hexdigest()",
        "password: z.string().min(8),",
        'KEY_PREFIX = "handoff-hub-"',
        'SECRET_KEY = os.environ["SECRET_KEY"]',
        "task-sk-abcdefghijklmnopqrstuvwxyz",
        'TOKEN_URL = "https://oauth2.googleapis.com/token"',
        "apiKey: config.openai.apiKey,",
        "API_KEY=$OPENAI_API_KEY",
        'SECRET="${SECRET_FROM_VAULT}"',
    ]:
        assert find_secrets(text) == [], text


def test_more_token_formats_detected():
    assert find_secrets("github_pat_" + "a1B2" * 8) == ["github_pat"]
    assert find_secrets("sk_live_" + "a1B2c3D4e5") == ["stripe_key"]
    assert find_secrets("sk_test_" + "a1B2c3D4e5") == ["stripe_key"]
    assert find_secrets("AIza" + "a" * 35) == ["google_api_key"]
    jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk"
    assert find_secrets(jwt) == ["jwt"]
    assert find_secrets("Authorization: Bearer abcdef0123456789abcdef") == ["bearer_token"]


def test_prose_is_not_flagged():
    for text in [
        "Rotate the token every week and keep the password policy strict.",
        "The key: value pairs are listed below.",
        "Token: refreshes automatically when the session is renewed",
        "Use a Bearer token in the Authorization header",
        "Set the sk_live flag in the dashboard",
        "export the data to CSV before the migration",
        "eyJ is how base64 JSON begins",
    ]:
        assert find_secrets(text) == [], text


def test_rate_limiter_evicts_idle_keys(clock):
    rl = RateLimiter(per_hour=5, now=clock)
    rl.hit("a")
    clock.advance(3601)
    rl.hit("b")
    assert "a" not in rl._hits and "b" in rl._hits
