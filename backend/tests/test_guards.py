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
