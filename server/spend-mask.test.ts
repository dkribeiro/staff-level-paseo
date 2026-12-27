import assert from "node:assert/strict";
import test from "node:test";

import { maskSecrets } from "./spend-mask.ts";

/** Every secret in these cases contains this word, so a leak is easy to see. */
const LEAK = /hunter/i;

function masks(cases: Array<[command: string, expected: string]>): void {
  for (const [command, expected] of cases) assert.equal(maskSecrets(command), expected);
}

test("masks environment assignments with secret-looking names", () => {
  masks([
    ["GITHUB_TOKEN=hunter2 gh pr list", "GITHUB_TOKEN=*** gh pr list"],
    ["export DB_PASSWORD='hunter 2' && npm test", "export DB_PASSWORD=*** && npm test"],
    ['STRIPE_KEY="hunter \\" 2" node pay.js', "STRIPE_KEY=*** node pay.js"],
    ["env PGPASSWORD=hunter2 psql -h db", "env PGPASSWORD=*** psql -h db"],
    ["MY_SECRET=hun'ter'\"hunter\" run", "MY_SECRET=*** run"],
    ["bash -c 'API_KEY=hunter2 ./run'", "bash -c 'API_KEY=*** ./run'"],
    ["cat > .env <<EOF\nSECRET_KEY=hunter2\nPORT=80\nEOF", "cat > .env <<EOF\nSECRET_KEY=***\nPORT=80\nEOF"],
    ["dbPassword=hunter2 authToken=hunter2 run", "dbPassword=*** authToken=*** run"],
    ["$env:API_TOKEN = 'hunter2'", "$env:API_TOKEN = ***"],
  ]);
});

test("masks flags that take a secret, quoted or not", () => {
  masks([
    ["tool --token hunter2 --verbose", "tool --token *** --verbose"],
    ["tool --token=hunter2 run", "tool --token=*** run"],
    ['tool --api-key "hunter 2" run', "tool --api-key *** run"],
    ["tool --password='hunter 2' run", "tool --password=*** run"],
    ["tool -token hunter2", "tool -token ***"],
    ["tool --client-secret \\\n  hunter2 run", "tool --client-secret \\\n  *** run"],
    ["tool --token -hunter2", "tool --token ***"],
  ]);
});

test("masks headers whole, also with a scheme in front of the secret", () => {
  masks([
    ['curl -H "Authorization: Bearer hunter2" https://x.dev', 'curl -H "Authorization: ***" https://x.dev'],
    ["curl -H 'authorization: token hunter2' https://x.dev", "curl -H 'authorization: ***' https://x.dev"],
    ["curl --header 'X-Api-Key: hunter2' https://x.dev", "curl --header 'X-Api-Key: ***' https://x.dev"],
    ['curl -H"Cookie: a=hunter2; b=hunter3" https://x.dev', 'curl -H"Cookie: ***" https://x.dev'],
    ["curl -H Authorization:hunter2 https://x.dev", "curl -H Authorization:*** https://x.dev"],
    ['sh -c "curl -H \\"Authorization: Basic hunter2==\\" https://x.dev"', 'sh -c "curl -H \\"Authorization: ***\\" https://x.dev"'],
    ["printf 'GET / HTTP/1.1\nAuthorization: Bearer hunter2\nHost: x'", "printf 'GET / HTTP/1.1\nAuthorization: ***\nHost: x'"],
    ["echo Bearer hunter2.hunter3", "echo Bearer ***"],
  ]);
});

test("masks the login part and secret parameters of a URL", () => {
  masks([
    ["psql postgres://me:hunter2@db:5432/app", "psql postgres://***@db:5432/app"],
    ["psql 'postgres://me:hunter@2@db/app?sslmode=on'", "psql 'postgres://***@db/app?sslmode=on'"],
    ["git clone https://hunter2@github.com/a/b", "git clone https://***@github.com/a/b"],
    ["redis-cli -u redis://:hunter2@cache:6379", "redis-cli -u redis://***@cache:6379"],
    ["curl 'https://x.dev/a?page=1&access_token=hunter2&sort=up'", "curl 'https://x.dev/a?page=1&access_token=***&sort=up'"],
    ["curl https://x.dev/a?api_key=hunter2&", "curl https://x.dev/a?api_key=***&"],
  ]);
});

test("masks secrets inside JSON, also when its quotes are escaped", () => {
  masks([
    [`curl -d '{"user":"me","password":"hunter 2"}' https://x.dev`, `curl -d '{"user":"me","password":"***"}' https://x.dev`],
    ['curl -d "{\\"token\\": \\"hunter2\\", \\"a\\": 1}" https://x.dev', 'curl -d "{\\"token\\": \\"***\\", \\"a\\": 1}" https://x.dev'],
    [`node -e "login({ apiKey: 'hunter2', region: 'eu' })"`, `node -e "login({ apiKey: '***', region: 'eu' })"`],
  ]);
});

test("masks the password options of common programs", () => {
  masks([
    ["curl -u me:hunter2 https://x.dev", "curl -u *** https://x.dev"],
    ["curl -sS --user 'me:hunter 2' https://x.dev", "curl -sS --user *** https://x.dev"],
    ["sshpass -p hunter2 ssh me@host", "sshpass -p *** ssh me@host"],
    ["mysql -u root -phunter2 app", "mysql -u root -p*** app"],
    ["redis-cli -h cache -a hunter2 ping", "redis-cli -h cache -a *** ping"],
    ["docker login -u me -p hunter2 ghcr.io", "docker login -u me -p *** ghcr.io"],
    ["echo hunter2 | docker login --password-stdin", "echo *** | docker login --password-stdin"],
    ["printf '%s' 'hunter2' | gh auth login --with-token", "printf *** | gh auth login --with-token"],
    ["gh secret set DEPLOY --body hunter2", "gh secret set DEPLOY --body ***"],
  ]);
});

test("masks well-known token shapes wherever they stand", () => {
  const tokens = [
    `ghp_${"a1B2".repeat(9)}`,
    `github_pat_${"a1B2".repeat(10)}`,
    `glpat-${"a1B2".repeat(5)}`,
    `sk-ant-api03-${"a1B2".repeat(6)}`,
    `xoxb-${"1234567890".repeat(2)}-abc`,
    `AKIA${"ABCD1234".repeat(2)}`,
    `AIza${"a1B2-".repeat(7)}`,
    `npm_${"a1B2".repeat(9)}`,
    `eyJ${"a1B2".repeat(5)}.eyJ${"a1B2".repeat(5)}.${"a1B2".repeat(5)}`,
  ];
  for (const token of tokens) assert.equal(maskSecrets(`run ${token} now`), "run *** now");
  assert.equal(
    maskSecrets("echo '-----BEGIN RSA PRIVATE KEY-----\nhunter\n-----END RSA PRIVATE KEY-----' > k"),
    "echo '***' > k",
  );
});

test("masks a long random value whatever its name is", () => {
  const random = "aB3dE5".repeat(7);
  masks([
    [`curl "https://x.dev/up?type=resumable&upload_id=${random}&part=1"`, 'curl "https://x.dev/up?type=resumable&upload_id=***&part=1"'],
    [`curl --form-string "ticket=${random}" https://x.dev`, 'curl --form-string "ticket=***" https://x.dev'],
  ]);
  const ordinary = `git log --format=${"abcdef0123".repeat(4)} && OUT=/Users/me/Some/Long/Folder1/With/Many/Parts run`;
  assert.equal(maskSecrets(ordinary), ordinary);
});

/** Each must lose its secret and keep the words around it. */
function hides(commands: string[]): void {
  for (const command of commands) {
    const masked = maskSecrets(command);
    assert.doesNotMatch(masked, /hunter|horse/i, command);
    assert.match(masked, /\*\*\*/, command);
    assert.equal(masked.split(/[\s=]/)[0], command.split(/[\s=]/)[0], command);
  }
}

function keeps(commands: string[]): void {
  for (const command of commands) assert.equal(maskSecrets(command), command);
}

test("masks a secret in a short option, joined, in a group, or after options with values", () => {
  masks([
    ["curl -sume:hunter2 https://x.dev", "curl -su*** https://x.dev"],
    ['curl -b"session=hunter2" https://x.dev', "curl -b*** https://x.dev"],
    ["docker --context prod login -p hunter2 x.dev", "docker --context prod login -p *** x.dev"],
    ["redis-cli -h h AUTH me hunter2", "redis-cli -h h AUTH *** ***"],
    ["npm config set //r.dev/:_authToken hunter2", "npm config set //r.dev/:_authToken ***"],
  ]);
  hides([
    "curl -ume:hunter2 x.dev", "curl -Uproxy:hunter2 x.dev", "curl -su me:hunter2 x.dev", "curl --user=me:hunter2 x.dev",
    "curl --proxy-user=me:hunter2 x.dev", "curl -E cert.pem:hunter2 x.dev", "docker -H tcp://h:2375 login -p hunter2 r.dev",
    "helm --kube-context p registry login -p hunter2 r.dev", "podman --log-level=debug login -u me -p hunter2",
    "docker --debug login -p hunter2", "docker login -phunter2", "sudo docker login -p hunter2", "az login -u me -p hunter2",
    "bash -c 'docker login -p hunter2'", 'ssh h "mysql -phunter2 app"', "X=$(docker login -p hunter2)",
    "mongosh -u me -p hunter2", "mongo -u me -phunter2", "mongodump -p hunter2", "redis-cli -ahunter2 ping",
    "redis-cli AUTH hunter2", "redis-cli config set requirepass hunter2", "gh secret set X -bhunter2", "gh secret set X --body=hunter2",
    "zip -P hunter2 a.zip f", "zip -rP hunter2 a.zip f", "unzip -P hunter2 a.zip", "7z a -phunter2 a.7z f", "ssh-keygen -N hunter2 -f k",
    "keytool -storepass hunter2", "vault login hunter2", "openssl enc -k hunter2", "openssl enc -pass pass:hunter2",
    "smbclient //h/s -U me%hunter2", "http -a me:hunter2 x.dev", "ldapsearch -x -w hunter2", "doppler secrets set API_KEY hunter2",
    "aws configure set aws_secret_access_key hunter2", "git config --global github.token hunter2",
  ]);
  keeps([
    "curl -sS -o out.json https://x.dev", "curl -I -X GET x.dev", "curl -fsSL https://x.dev/install.sh", "curl -s -b cookies.txt x.dev",
    'curl -u "$USER:$TOKEN" x.dev', "docker run -p 8080:80 nginx", "docker compose -p myproj up", "docker compose --profile login up -p x",
    "docker --context prod ps -p", "mongosh --port 27017 -u me", "mysql -u root -P 3306 -h db", "redis-cli -p 6379 ping",
    "redis-cli -n 1 get user:auth", "kubectl --context p get pods", "openssl req -key k.pem -keyform PEM", "git config user.name me",
    "unzip -p a.zip f", "gh secret list",
  ]);
});

test("masks what is given on standard input to a command that takes a secret there", () => {
  masks([
    ["echo hunter2 | gh secret set X", "echo *** | gh secret set X"],
    ['gh secret set X <<< "hunter2"', "gh secret set X <<< ***"],
    ["cat <<EOF | gh secret set X\nhunter2\nEOF\nls", "cat <<EOF | gh secret set X\n***\nEOF\nls"],
    ["cd a && printf %s hunter2 | tr -d x | gh secret set X", "cd a && printf *** | tr -d x | gh secret set X"],
  ]);
  hides([
    "gh secret set X <<< hunter2", "docker login -u me --password-stdin <<< hunter2", "echo hunter2 | sudo -S ls",
    "vercel env add API_KEY production <<< hunter2", "gh secret set X <<EOF\nhunter2\nEOF", "(echo hunter2) | gh secret set X",
    "{ echo hunter2; } | gh secret set X", "echo me:hunter2 | chpasswd", "echo hunter2 | ssh h 'docker login --password-stdin'",
    "echo hunter2 | kubectl create secret generic x --from-file=password=/dev/stdin", "bash -c 'echo hunter2 | gh secret set X'",
    "PASSWORD=$(echo hunter2) run", "PASSWORD=`echo hunter2` run", "PASSWORD=$(echo hunter2 | tr -d ')') run",
  ]);
  keeps([
    'echo "hello world" | grep hello', "echo done | tee log.txt", "gh secret set X < secret.txt", 'gh secret set X <<< "$TOKEN"',
    'echo "$TOKEN" | gh secret set X', "printf '%s' \"$TOKEN\" | gh secret set X", "echo start; cat f | gh secret set X",
    "echo a && gh secret set X < f", "PASSWORD=$(cat f) run", "cat <<EOF | grep x\nhello there\nEOF",
  ]);
});

test("masks a secret by its place in a command, whatever the program is", () => {
  masks([
    ["kubectl create secret generic x --from-literal=pw=hunter2 --from-literal user=hunter3", "kubectl create secret generic x --from-literal=pw=*** --from-literal user=***"],
    ["twine upload -u me -p hunter2 dist/*", "twine upload -u me -p *** dist/*"],
    ["htpasswd -b f me hunter2", "htpasswd -b f me ***"],
    ["rclone config create x s3 access_key_id AK secret_access_key hunter2", "rclone config create x s3 access_key_id AK secret_access_key ***"],
  ]);
  hides([
    "vault kv put secret/app pw=hunter2", "oc create secret generic x --from-literal='pw=hunter2'", "tool -p hunter2 -u me run", "tool --user me -p hunter2",
    "tool --username=me -phunter2", "htpasswd -nbB me hunter2", "htpasswd -bc f me 'hunter2'", "mosquitto_passwd -b f me hunter2",
    "rclone config create x ftp user me pass hunter2", "tool config set name x api-key hunter2",
  ]);
  keeps([
    "docker run -u 1000 -p 8080:80 nginx", "docker run -u me -p 127.0.0.1:80:80/tcp nginx", "docker exec -u root web mkdir -p /x/y", "sudo -u me mkdir -p a/b",
    "psql -p 5432 -U me db", "cp -u -p a b", 'tool -u me -p "$PASSWORD"', "docker compose -p proj exec -u me web ls",
    "git add src/api_token.ts src/b.ts", "git config credential.helper store", "kubectl set image deploy/token-svc app=img:2", "kubectl get secret x -o yaml",
    "kubectl create secret generic x --from-file=./dir", "rg -n secret server/", "docker run -p 8080:80 nginx", "ssh -p 22 host ls", "mkdir -p a/b && cp -p x y",
    "npm test -- --grep 'password rules'", "htpasswd -n me",
  ]);
});

test("masks webhook and bot addresses, whose path is the secret", () => {
  masks([
    ["curl -d x https://hooks.slack.com/services/T0/B0/hunter2", "curl -d x https://hooks.slack.com/services/***"],
    ["export SLACK_WEBHOOK_URL='https://hooks.slack.com/services/T0/B0/hunter2'", "export SLACK_WEBHOOK_URL='https://hooks.slack.com/services/***'"],
    ["curl https://discord.com/api/webhooks/12/hunter2 -d x", "curl https://discord.com/api/webhooks/*** -d x"],
    ["curl https://discordapp.com/api/v10/webhooks/12/hunter2", "curl https://discordapp.com/api/v10/webhooks/***"],
    ["curl https://api.telegram.org/bot12:hunter2/sendMessage", "curl https://api.telegram.org/bot***/sendMessage"],
    ["curl https://api.telegram.org/file/bot12:hunter2/a.jpg", "curl https://api.telegram.org/file/bot***/a.jpg"],
  ]);
});

test("masks the passwords in SQL", () => {
  masks([
    [`mysql -e "CREATE USER 'a'@'%' IDENTIFIED BY 'hunter2'"`, `mysql -e "CREATE USER 'a'@'%' IDENTIFIED BY '***'"`],
    [`mysql -e "ALTER USER a IDENTIFIED WITH caching_sha2_password BY 'hunter2'; SELECT 1"`, `mysql -e "ALTER USER a IDENTIFIED WITH caching_sha2_password BY '***'; SELECT 1"`],
    [`psql -c "ALTER USER a WITH PASSWORD 'hunter''s'"`, `psql -c "ALTER USER a WITH PASSWORD '***'"`],
    [`psql -c "create role a login encrypted password 'hunter2' valid until 'x'"`, `psql -c "create role a login encrypted password '***' valid until 'x'"`],
    [`psql -c 'ALTER ROLE a PASSWORD '\\''hunter2'\\'''`, `psql -c 'ALTER ROLE a PASSWORD '\\''***'\\'''`],
    [`ssh h "psql -c \\"ALTER ROLE a PASSWORD 'hunter2'\\""`, `ssh h "psql -c \\"ALTER ROLE a PASSWORD '***'\\""`],
    ["psql <<EOF\nCREATE USER a PASSWORD 'hunter2';\nEOF", "psql <<EOF\nCREATE USER a PASSWORD '***';\nEOF"],
  ]);
  hides([`psql -c "ALTER USER a PASSWORD 'hunter2`]);
});

test("masks what is printed into a file for secrets", () => {
  masks([
    ["echo hunter2 > api_key.txt", "echo *** > api_key.txt"],
    ['echo -n "hunter2" > ~/.token && ls', "echo -n *** > ~/.token && ls"],
    ['echo "machine h login u password hunter2" >> ~/.netrc', "echo *** >> ~/.netrc"],
    ["printf '%s' hunter2 >| 'secrets/db_password'", "printf *** >| 'secrets/db_password'"],
    ["> ~/.pgpass echo h:5432:db:u:hunter2", "> ~/.pgpass echo ***"],
    ["echo hunter2 > certs/prod.key", "echo *** > certs/prod.key"],
    ["cat > .npm-token <<< hunter2", "cat > .npm-token <<< ***"],
    ["cat > credentials.json <<EOF\nhunter2\nEOF", "cat > credentials.json <<EOF\n***\nEOF"],
  ]);
});

test("masks the secrets in options and words of keychains, user tools and cloud programs", () => {
  masks([
    ["security add-generic-password -a me -s site -w hunter2", "security add-generic-password -a me -s site -w ***"],
    ["security unlock-keychain -p hunter2 login.keychain", "security unlock-keychain -p *** login.keychain"],
    ["sudo useradd -m -p hunter2 bob", "sudo useradd -m -p *** bob"],
    ["useradd -mp hunter2 bob", "useradd -mp *** bob"],
    ["mysqladmin -u root password hunter2", "mysqladmin -u root password ***"],
    ["vercel -t hunter2 deploy", "vercel -t *** deploy"],
    ["doctl auth init -t hunter2", "doctl auth init -t ***"],
    ["flyctl -t hunter2 deploy", "flyctl -t *** deploy"],
    ["fly deploy -t FlyV1_hunter2_hunter2", "fly deploy -t ***"],
    ["ngrok authtoken hunter2", "ngrok authtoken ***"],
  ]);
});

test("masks short names for a password or a secret key, and what is added to a secret", () => {
  masks([
    ["DB_PW=hunter2 run", "DB_PW=*** run"],
    ["export STRIPE_SK=hunter2", "export STRIPE_SK=***"],
    ["TOKEN+=hunter2", "TOKEN+=***"],
    ["dbPw=hunter2 run --db-pw hunter2", "dbPw=*** run --db-pw ***"],
  ]);
});

test("what only looks like these forms stays readable", () => {
  keeps([
    "tar -t -f a.tar && tar -tzf b.tgz",
    "docker run -t alpine ls",
    "fly -t ci set-pipeline -p app -c pipeline.yml",
    "echo x > notes.txt",
    "echo 'export const a = 1' > src/tokens.ts",
    "echo done > password.test.js 2> errors.txt",
    "echo hello > /dev/null",
    'echo "$KEY" > ~/.token',
    "openssl rand -hex 32 > secret.txt",
    "cat token.txt > copy.txt",
    "echo done < token.txt",
    "echo 'see api_key.txt' > notes.txt",
    "security find-generic-password -w -s site -a me",
    "security list-keychains -d user",
    "useradd -m bob",
    "mysqladmin -u root status",
    `mysql -e "SELECT user, password FROM accounts WHERE name = 'bob'"`,
    "grep -n password 'notes.txt'",
    "git commit -m 'ask for a password when a user signs in'",
    "ngrok http 3000",
    "vercel deploy --prod",
    "curl https://api.telegram.org/bot$TOKEN/getMe",
    'curl "https://hooks.slack.com/services/$SLACK_PATH"',
    "open https://discord.com/developers/docs/resources/webhook",
    `aws dynamodb get-item --key '{"pk":{"S":"a"},"sk":{"S":"b"}}'`,
    "TOKEN_COUNT+=1",
    `psql -c "ALTER USER a WITH PASSWORD '$PW'"`,
  ]);
});

test("a secret name may end in a number, a version or an environment", () => {
  hides([
    "API_KEY_PROD=hunter2 run", "DB_PASS_PROD=hunter2 run", "STRIPE_KEY_LIVE=hunter2 run", "export GH_PAT_CI=hunter2",
    "PRIVATE_KEY_B64=hunter2 run", "PASSWORD1=hunter2 run", "API_KEY2=hunter2 run", "API_KEY_ACME=hunter2 run",
  ]);
  keeps([
    "NODE_ENV_PROD=production run", "KEY_COUNT_2=5 run", "TOKENIZER_V2=gpt run", "MAX_TOKENS_PROD=4000 run",
    "API_KEY_FILE_PROD=/etc/k run", "TOKEN_URL_PROD=https://x.dev/token run", "SORT_KEY_V2=id run",
  ]);
});

test("quotes, comments and heredocs are read as the shell reads them", () => {
  masks([
    ["export PASSWORD=$'it\\'s hunter2' && ls", "export PASSWORD=*** && ls"],
    ["curl -H $'Authorization: Bearer it\\'s hunter2' x.dev", "curl -H $'Authorization: ***' x.dev"],
    ["mysql -u me -p$'a\\'b hunter2' app", "mysql -u me -p*** app"],
    [`curl -H 'Authorization: Digest username="me", response="hunter2"' x.dev`, "curl -H 'Authorization: ***' x.dev"],
  ]);
  const spaced = [
    "mysql -u me -p'correct horse'", 'export API_PASSWORD=abc"correct horse"', 'curl -u me:"correct horse" x.dev',
    'sshpass -p abc"correct horse" ssh h', "redis-cli -a 'x;correct horse' ping", "bash -c 'API_PASSWORD=abc\"correct horse\" run'",
  ];
  for (const command of spaced) {
    hides([command]);
    for (const before of ["# don't", "ls # it's here", "cat > f <<'EOF'\nI don't\nEOF"]) {
      assert.equal(maskSecrets(`${before}\n${command}`), `${before}\n${maskSecrets(command)}`);
    }
  }
  keeps(["ls # it's fine\ngit commit -m \"docs: password rules\"", "echo a#b 'c # d' && ls"]);
});

test("a value ends with its quote, unless the word goes on after it", () => {
  masks([
    ["curl -H 'X-Token: 'hunter2 x.dev", "curl -H 'X-Token: '*** x.dev"],
    ["curl -H \"Authorization: Bearer \"hunter2 x.dev", "curl -H \"Authorization: *** x.dev"],
    ["env 'API_KEY='\"hunter2 x\" run", "env 'API_KEY='*** run"],
    ["cat <<EOF\nf({ token: \"hunter2\".repeat(9), a: \"b\" })\nEOF", "cat <<EOF\nf({ token: \"***\".repeat(9), a: \"b\" })\nEOF"],
    ["cat <<EOF\nOpen `app?token=hunter2` or `ls`\nEOF", "cat <<EOF\nOpen `app?token=***` or `ls`\nEOF"],
  ]);
  keeps([
    "grep '^API_KEY=' .env | cut -d'=' -f2", "K=$(grep -E '^API_TOKEN=' .env); run 'a'", 'grep -q "^API_KEY=" .env && echo "yes"',
    "run 'API_KEY='$KEY 'x'", "grep 'token: ' f 'g'",
  ]);
});

test("masking takes linear time", () => {
  const shapes = [
    "a=1;", "echo x ", "curl x && ", "token=$(", "\"$(", "a_token=$x ", "eyJ-", "max", "'a' ", "`", "<<A\n", "((", "cookie: $(", "login -p ", "sudo -a ",
  ];
  for (const shape of shapes) {
    for (const quote of ["", "'", '"']) {
      const command = quote + shape.repeat(99_000 / shape.length);
      const started = performance.now();
      maskSecrets(command);
      const took = performance.now() - started;
      assert.ok(took < 1_000, `${quote}${JSON.stringify(shape)} took ${Math.round(took)} ms`);
    }
  }
});

test("a very long command keeps its start, and the rest is marked as cut", () => {
  const long = "word ".repeat(19_000);
  assert.equal(maskSecrets(`ls ${long}`), `ls ${long}`);

  const cut = maskSecrets(`ls ${long}${long}hunter2`);
  assert.ok(cut.length <= 100_000 && cut.startsWith("ls word word"), String(cut.length));
  assert.match(cut, /word … \(cut\)$/);
  assert.equal(maskSecrets(cut), cut);

  const filler = (length: number) => "x ".repeat(length / 2);
  const token = `ghp_${"hunter".repeat(6)}`;
  for (let before = 99_900; before <= 100_000; before += 10) {
    for (const secret of [`run ${token} `, "curl https://me:hunter2@x.dev ", "git clone ftp://me:hun!ter2hunter2@x.dev "]) {
      assert.doesNotMatch(maskSecrets(filler(before) + secret + filler(200)), /hun/, `${secret} at ${before}`);
    }
  }
  assert.doesNotMatch(maskSecrets(`curl ftp://me:hunter2${"x".repeat(200_000)}@x.dev`), LEAK);
  // The command that says that this is a secret can be in the part that is cut.
  for (const command of [
    `echo hunter2 ${filler(100_000)} | docker login --password-stdin`,
    `echo hunter2 | tr -d "${filler(100_000)}" | docker login --password-stdin`,
    `(cat <<EOF\nhunter2\n${filler(100_000)}\nEOF\n) | chpasswd`,
  ]) assert.doesNotMatch(maskSecrets(command), LEAK, command.slice(0, 30));
});

test("a quote that never closes does not let the secret through", () => {
  for (const command of ['TOKEN="hunter2 a', "tool --password 'hunter2 a", 'curl -H "Authorization: Bearer hunter2']) {
    assert.doesNotMatch(maskSecrets(command), LEAK);
  }
});

test("keeps commands without secrets as they are", () => {
  const commands = [
    "cd /workspace && git status --short 2>&1 | head -20",
    "PWD=/tmp NODE_ENV=test npm run build -- --max-tokens 100",
    "git commit --author=me -m 'add keyboard help'",
    "ssh git@github.com",
    "git clone ssh://git@github.com/a/b",
    "curl -s https://x.dev/a?page=2",
    "TOKEN=$OTHER_TOKEN curl -H \"Authorization: Bearer $TOKEN\" https://x.dev",
    "tool --key-file ./id --token-url https://x.dev/token",
    "mkdir -p src && cp -p a b",
    "rg 'token' src",
    "python3 - <<'PY'\nprint(sorted(rows, key=len))\nPY",
  ];
  for (const command of commands) assert.equal(maskSecrets(command), command);
});

test("masking twice changes nothing more, and long commands stay fast", () => {
  const once = maskSecrets("A_TOKEN=hunter2 curl -u me:hunter2 -H 'Authorization: Bearer hunter2' https://a:hunter2@x.dev");
  assert.doesNotMatch(once, LEAK);
  assert.equal(maskSecrets(once), once);

  const started = performance.now();
  for (const piece of ["a", "a:", "'", '"', "token=", "-", "\\", "a@", "://a:", "key: "]) maskSecrets(piece.repeat(100_000 / piece.length));
  assert.ok(performance.now() - started < 3_000, `took ${performance.now() - started} ms`);
});
