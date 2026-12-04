import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";

const {
	default: registerGuard,
	classify,
	GUARD_CLASSIFY_EVENT,
	PROTECTED_BRANCHES,
} = await import("../extensions/guard.ts");

delete process.env.ME_PI_GUARD;
delete process.env.ME_PI_UNATTENDED;

const onMain = () => "main";
const onFeature = () => "feature/x";

test("flags pushes to main/master, history rewrites, discards, and recursive rm", () => {
	for (const [command, branch, label] of [
		["git push origin main", onFeature, "push to main/master"],
		["git push -u origin master", onFeature, "push to main/master"],
		["git push origin HEAD:main", onFeature, "push to main/master"],
		["git push origin feature/x:refs/heads/main", onFeature, "push to main/master"],
		["git push", onMain, "push to main/master"],
		["git push origin", onMain, "push to main/master"],
		["git push origin HEAD", onMain, "push to main/master"],
		["git push origin main 2>&1 | tail", onFeature, "push to main/master"],
		["git push origin 2>&1", onMain, "push to main/master"],
		["git push origin 2>&1 | tail -3", onMain, "push to main/master"],
		["git push origin >/dev/null 2>&1", onMain, "push to main/master"],
		["git push origin > log", onMain, "push to main/master"],
		["git push origin 2>> log", onMain, "push to main/master"],
		["git push origin &>/dev/null", onMain, "push to main/master"],
		["git push origin &>> log", onMain, "push to main/master"],
		["git push origin >| log", onMain, "push to main/master"],
		["git push origin >&2", onMain, "push to main/master"],
		["git push origin>log", onMain, "push to main/master"],
		["git push origin 2>&1 feature/x:main", onMain, "push to main/master"],
		["git push 2>&1 origin", onMain, "push to main/master"],
		["git push -f origin 2>&1", onFeature, "force push"],
		["git checkout -- src 2>&1", onFeature, "discard changes (git checkout)"],
		["git restore src 2>&1", onFeature, "discard changes (git restore)"],
		["git branch -D old 2>&1", onFeature, "git branch -D"],
		["git push origin main&>/dev/null", onFeature, "push to main/master"],
		["git push --force&>/dev/null origin x", onFeature, "force push"],
		["git push -f&>x origin x", onFeature, "force push"],
		["git reset --hard&>x", onFeature, "git reset --hard"],
		["git clean -fd&>x", onFeature, "git clean -f"],
		["git push origin main|&tee log", onFeature, "push to main/master"],
		['git push origin "a>b:main"', onFeature, "push to main/master"],
		["git push origin 'x<y>:main'", onFeature, "push to main/master"],
		['git push origin "x" --force&>log', onFeature, "force push"],
		['git push -f&>x "origin" x', onFeature, "force push"],
		['git push "origin" main&>log', onFeature, "push to main/master"],
		['git reset --hard&>x -- "a"', onFeature, "git reset --hard"],
		['git clean -fd&>x "p"', onFeature, "git clean -f"],
		['git push "origin"&>x', onMain, "push to main/master"],
		['git push "origin" 2>&1', onMain, "push to main/master"],
		["git push origin >&2; git push --force", onFeature, "force push"],
		["git push origin &>/dev/null && git reset --hard", onFeature, "git reset --hard"],
		["git push origin &>/dev/null && rm -rf ~", onFeature, "recursive rm"],
		["git push origin < f main", onFeature, "push to main/master"],
		["git push origin <<< x main", onFeature, "push to main/master"],
		["rm -rf&>x dist", onFeature, "recursive rm"],
		["git push --all origin", onFeature, "push to main/master"],
		["git push --delete origin main", onFeature, "push to main/master"],
		["git -C /some/path push origin main", onFeature, "push to main/master"],
		["rtk proxy git push origin main", onFeature, "push to main/master"],
		["GIT_SSH_COMMAND='ssh -i k' git push origin main", onFeature, "push to main/master"],
		["git push origin feature/x && git push origin main", onFeature, "push to main/master"],
		['bash -c "git push origin main"', onFeature, "push to main/master"],
		["sh -c 'git push origin main'", onFeature, "push to main/master"],
		["(git push origin main)", onFeature, "push to main/master"],
		["echo $(git push origin main)", onFeature, "push to main/master"],
		['git push origin "main"', onFeature, "push to main/master"],
		["git push origin 'master'", onFeature, "push to main/master"],
		["cd ../other && git push", onFeature, "push after changing directory or branch (target unknown)"],
		["git -C ../other push", onFeature, "push after changing directory or branch (target unknown)"],
		["git push --force origin feature/x", onFeature, "force push"],
		["git push -f", onFeature, "force push"],
		["git push --force-with-lease origin feature/x", onFeature, "force push"],
		["git push origin +feature/x", onFeature, "force push"],
		["git reset --hard HEAD~1", onFeature, "git reset --hard"],
		["git clean -fdx", onFeature, "git clean -f"],
		["git checkout -- src/a.ts", onFeature, "discard changes (git checkout)"],
		["git checkout .", onFeature, "discard changes (git checkout)"],
		["git restore src/a.ts", onFeature, "discard changes (git restore)"],
		["git restore --staged --worktree src/a.ts", onFeature, "discard changes (git restore)"],
		["git branch -D old", onFeature, "git branch -D"],
		["git branch --delete --force old", onFeature, "git branch -D"],
		["rm -rf .git", onFeature, "recursive rm"],
		["rm -rf .", onFeature, "recursive rm"],
		["rm -rf ./", onFeature, "recursive rm"],
		["rm -rf .env", onFeature, "recursive rm"],
		["rm -rf src/.git", onFeature, "recursive rm"],
		["rm -rf src /etc", onFeature, "recursive rm"],
		["rm -rf src/*", onFeature, "recursive rm"],
		["rm -rf {.,..}", onFeature, "recursive rm"],
		["rm -rf `pwd`", onFeature, "recursive rm"],
		["rm -rf src \\\n/etc", onFeature, "recursive rm"],
		["rm -rf \\.\\.", onFeature, "recursive rm"],
		["cd ~ && rm -rf Documents", onFeature, "recursive rm"],
		["pushd ~; rm -rf Documents", onFeature, "recursive rm"],
		['c""d ~ && rm -rf Documents', onFeature, "recursive rm"],
		[`c\${U}d ~; rm -rf Documents`, onFeature, "recursive rm"],
		["popd; rm -rf Documents", onFeature, "recursive rm"],
		[". <(cat <<'EOF'\ncd ~\nEOF\n)\nrm -rf Documents", onFeature, "recursive rm"],
		[`echo "a -m 'b"; cd ~; echo "c'"; rm -rf Documents`, onFeature, "recursive rm"],
		['find ~/Documents -maxdepth 0 -execdir rm -rf Documents ";"', onFeature, "recursive rm"],
		["rm -rf src ';' ~", onFeature, "recursive rm"],
		['rm -rf src ";" /etc', onFeature, "recursive rm"],
		['rm -rf dist ";" /etc', onFeature, "recursive rm"],
		["echo ~ | xargs rm -rf src", onFeature, "recursive rm"],
		["rm -rf -- src -/../../x", onFeature, "recursive rm"],
		["rm -rf src -/../../Documents", onFeature, "recursive rm"],
		['rm -rf dist "--" -/../../Documents', onFeature, "recursive rm"],
		["ssh localhost nohup rm -rf Documents", onFeature, "recursive rm"],
		["tmux new-session -d -c / nohup rm -rf Users", onFeature, "recursive rm"],
		["sudo -D/ rm -rf etc", onFeature, "recursive rm"],
		["env -C/ rm -rf Users", onFeature, "recursive rm"],
		["env --chdir=/ rm -rf Users", onFeature, "recursive rm"],
		["rm -rf dist/../src", onFeature, "recursive rm"],
		["rm -rf *", onFeature, "recursive rm"],
		["rm -rf $DIR", onFeature, "recursive rm"],
		["rm -rf ~", onFeature, "recursive rm"],
		["rm -rf /tmp/", onFeature, "recursive rm"],
		["rm -rf /tmp/*", onFeature, "recursive rm"],
		["rm -rf /var/folders/*", onFeature, "recursive rm"],
		['rm -rf "$TMPDIR"/*', onFeature, "recursive rm"],
		["rm -rf $TMPDIR/x", onFeature, "recursive rm"],
		["rm -rf /tmp/a*", onFeature, "recursive rm"],
		["rm -rf /tmp/x/../../etc", onFeature, "recursive rm"],
		["rm -rf /tmpx", onFeature, "recursive rm"],
		["rm -rf dist*", onFeature, "recursive rm"],
		[`rm -rf "\${TMPDIR:?}"/*`, onFeature, "recursive rm"],
		["rm -rf /var/folders/ab/cd/T/x*", onFeature, "recursive rm"],
		...[
			"rm -rf dist 2>&1 /Users",
			`rm -rf "\${TMPDIR:?}/x" &>/dev/null /Users`,
			"rm -rf dist >| log /Users",
			"rm -rf dist &>>log /Users",
			"rm -rf dist >&2 /Users",
			"rm -rf dist 2>&1 ~",
			`rm -rf "\${TMPDIR:?}/x" 2>/dev/null /Users`,
			"rm -rf dist &> log /Users",
			"rm -rf dist >|log /Users",
			"rm -rf dist 2>&- /Users",
			'rm -rf dist ">" /Users',
			"rm -rf /tmp/&>/dev/null",
			"rm -rf /tmp/&>>log",
			`rm -rf "\${TMPDIR:?}/"&>/dev/null`,
			`rm -rf \${TMPDIR:?}/&>/dev/null`,
			"rm -rf /var/folders/ab/cd/T/&>/dev/null",
			"rm -rf /tmp/>/dev/null",
			"rm -rf /tmp/>&2",
			"rm -rf&>/dev/null /Users",
			"rm -f --recursive&>/dev/null /Users",
			"rm -R&>x /Users",
			"rm -rf>/dev/null /Users",
			"rm -r>log /Users",
		].map((command) => [command, onFeature, "recursive rm"]),
		...[
			`TMPDIR=/ rm -rf "\${TMPDIR:?}/Users"`,
			`export TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`export TMPDIR=/ && rm -rf "\${TMPDIR:?}/Users"`,
			`\\export TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`builtin export TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`declare -x TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`f() { local TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"; }; f`,
			`typeset TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`read TMPDIR <<< /; rm -rf "\${TMPDIR:?}/Users"`,
			`printf -v TMPDIR /; rm -rf "\${TMPDIR:?}/Users"`,
			`export TMP''DIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`declare -x TM"P"DIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`export TMP""DIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`env TMPDIR=/ rm -rf "\${TMPDIR:?}/Users"`,
			`/usr/bin/env TMPDIR=/ rm -rf "\${TMPDIR:?}/Users"`,
			`env -i rm -rf "\${TMPDIR:?}/Users"`,
			`sudo rm -rf "\${TMPDIR:?}/Users"`,
			`/usr/bin/sudo rm -rf "\${TMPDIR:?}/Users"`,
			`doas true; rm -rf "\${TMPDIR:?}/Users"`,
			`su -l x; rm -rf "\${TMPDIR:?}/Users"`,
			`runuser -u x true; rm -rf "\${TMPDIR:?}/Users"`,
			`pkexec true; rm -rf "\${TMPDIR:?}/Users"`,
			`unset TMPDIR; rm -rf "\${TMPDIR:?}/Users"`,
			`set -a; . ./vars; rm -rf "\${TMPDIR:?}/Users"`,
			`set -a && source vars && rm -rf "\${TMPDIR:?}/Users"`,
			`source ./vars; rm -rf "\${TMPDIR:?}/Users"`,
			`. ./vars; rm -rf "\${TMPDIR:?}/Users"`,
			`cd /tmp/x && . vars && rm -rf "\${TMPDIR:?}/Users"`,
			`.>/dev/null ./v; rm -rf "\${TMPDIR:?}/Users"`,
			`.>>x ./v; rm -rf "\${TMPDIR:?}/Users"`,
			`.>|x ./v; rm -rf "\${TMPDIR:?}/Users"`,
			`bash -c 'TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"'`,
			`z=TMP; z+=DIR=/; ((z)); rm -rf "\${TMPDIR:?}/Users"`,
			`e{xport,} TMP{DIR,}=/; rm -rf "\${TMPDIR:?}/Users"`,
			`$x TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`,
			`rm -rf "\${TMPDIR:?}/x" "\${TMPDIR:?}/$y"`,
			`git commit -m "x" <<< "$(export TMPDIR=/)"; rm -rf "\${TMPDIR:?}/Users"`,
		].map((command) => [command, onFeature, "recursive rm"]),
		["git push -o ci.skip origin", onMain, "push to main/master"],
		["git push --repo=origin main", onFeature, "push to main/master"],
		["/bin/rm -rf ~/src", onFeature, "recursive rm"],
		["find . -name x -exec rm -rf {} \\;", onFeature, "recursive rm"],
		["find . -name x -print0 | xargs -0 rm -rf", onFeature, "recursive rm"],
		["git checkout main && git push", onFeature, "push after changing directory or branch (target unknown)"],
		["git switch main; git push origin HEAD", onFeature, "push after changing directory or branch (target unknown)"],
		["/usr/bin/git push origin main", onFeature, "push to main/master"],
		['bash -lc "git push origin main"', onFeature, "push to main/master"],
		['zsh -c "git push origin main"', onFeature, "push to main/master"],
		['eval "git push origin main"', onFeature, "push to main/master"],
		["env -i git push origin main", onFeature, "push to main/master"],
		["if true; then git push origin main; fi", onFeature, "push to main/master"],
		["nohup git push origin main", onFeature, "push to main/master"],
		["{ git push origin main; }", onFeature, "push to main/master"],
		["bash <<EOF\ngit push origin main\nEOF", onFeature, "push to main/master"],
		["git commit -F - <<EOF && git push origin main\nmsg\nEOF", onFeature, "push to main/master"],
		["python3 - <<EOF\n$(rm -rf ~)\nEOF", onFeature, "recursive rm"],
		["python3 - <<\\EOF\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF' | sh\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF' 2>&1 | bash\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		[`eval "$(python3 - <<'EOF'\nrm -rf ~\nEOF\n)"`, onFeature, "recursive rm"],
		["source <(node - <<'EOF'\nrm -rf ~\nEOF\n)", onFeature, "recursive rm"],
		["python3 - <<'EOF'\nprint(1)\nEOF\nrm -rf ~", onFeature, "recursive rm"],
		["python3 - <<'EOF' && rm -rf ~\nprint(1)\nEOF", onFeature, "recursive rm"],
		["echo \"\npython3 - <<'EOF'\n$(rm -rf ~)\nEOF\n\"", onFeature, "recursive rm"],
		["wc -l <<X\npython3 - <<'EOF'\n$(rm -rf ~)\nEOF\nX", onFeature, "recursive rm"],
		["cat <<'X'\npython3 - <<'EOF'\nX\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["(\npython3 - <<'EOF'\nrm -rf ~\nEOF\n) | /bin/sh", onFeature, "recursive rm"],
		["cat > notes.md <<'EOF'\nrm -rf ~/src\nEOF", onFeature, "recursive rm"],
		["cat > run.sh <<'EOF'\nrm -rf ~\nEOF\nchmod +x r*.sh && ./r*.sh", onFeature, "recursive rm"],
		["cat > Makefile <<'EOF'\nx:\n\trm -rf ~\nEOF\nmake x", onFeature, "recursive rm"],
		["sudo python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["ssh h python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["pythonx - <<'EOF'\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF'\nrm -rf ~\nEOFX\nrm -rf ~", onFeature, "recursive rm"],
		["bash <<'EOF'\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["cat > run.sh <<'EOF' && sh run.sh\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["cat > x <<EOF\n$(rm -rf ~)\nEOF", onFeature, "recursive rm"],
		["tee x <<'EOF' | sh\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["bash <<X && python3 - <<'EOF'\nrm -rf ~\nX\nprint(1)\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF'\nEOF\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["cat > f <<'EOF'\n\nEOF\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF'X\nprint(1)\nEOFX\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF'\r\nprint(1)\r\nEOF\r\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF' \\\n| sh\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF'\nrm -rf ~", onFeature, "recursive rm"],
		[`eval "$(\npython3 - <<'EOF'\nrm -rf ~\nEOF\n)"`, onFeature, "recursive rm"],
		["(python3 - <<'EOF'\nrm -rf ~\nEOF\n) | sh", onFeature, "recursive rm"],
		["for i in 1; do\npython3 - <<'EOF'\nrm -rf ~\nEOF\ndone | bash", onFeature, "recursive rm"],
		["python3 - <<'EOF' > >(sh)\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["python3 - <<'EOF' > r.sh && sh r.sh\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["cat > run.sh <<'EOF'\nrm -rf ~\nEOF\nbash run.sh", onFeature, "recursive rm"],
		["cat > run.sh <<'EOF'\nrm -rf ~\nEOF\nchmod +x run.sh && ./run.sh", onFeature, "recursive rm"],
		["python3 - <<'EOF' > out.sh\nrm -rf ~\nEOF\n. ./out.sh", onFeature, "recursive rm"],
		["python3 - <<'EOF' && rm -rf ~\nprint(1)\nEOF", onFeature, "recursive rm"],
		["echo \"\npython3 - <<'EOF'\n$(rm -rf ~)\nEOF\n\"", onFeature, "recursive rm"],
		["wc -l <<X\npython3 - <<'EOF'\n$(rm -rf ~)\nEOF\nX", onFeature, "recursive rm"],
		["cat <<'X'\npython3 - <<'EOF'\nX\nrm -rf ~\nEOF", onFeature, "recursive rm"],
		["(\npython3 - <<'EOF'\nrm -rf ~\nEOF\n) | /bin/sh", onFeature, "recursive rm"],
		["cat > notes.md <<'EOF'\nrm -rf ~/src\nEOF", onFeature, "recursive rm"],
		["cat > run.sh <<'EOF'\nrm -rf ~\nEOF\nchmod +x r*.sh && ./r*.sh", onFeature, "recursive rm"],
		["cat > Makefile <<'EOF'\nx:\n\trm -rf ~\nEOF\nmake x", onFeature, "recursive rm"],
		["python3 - <<'EOF'\nx = 1\nEOF\ngit push -f origin main", onFeature, "force push"],
		["git commit --amend --no-edit", onFeature, "history rewrite (commit --amend)"],
		["git rebase -i HEAD~3", onFeature, "history rewrite (rebase)"],
		["git filter-repo --path x", onFeature, "history rewrite (filter-repo)"],
		["git switch -f main", onFeature, "discard changes (git switch)"],
		["git stash drop", onFeature, "git stash drop"],
		["git stash clear", onFeature, "git stash clear"],
		['git log --format="$(git push origin main)"', onFeature, "push to main/master"],
		['git commit -m "$(git push origin main)"', onFeature, "push to main/master"],
		['git commit -m "\x60rm -rf src\x60"', onFeature, "recursive rm"],
		["rm -R ~/src", onFeature, "recursive rm"],
		["rm --recursive ~/src", onFeature, "recursive rm"],
		['sh -c "rm -rf ~/x"', onFeature, "recursive rm"],
		["find . -name x | xargs rm -rf", onFeature, "recursive rm"],
	]) {
		assert.equal(classify(command, branch), label, command);
	}
});

test("must-ask regressions: past bypasses still ask", () => {
	for (const [command, branch, source] of [
		["python3 - <<'EOF' | sh\nrm -rf ~\nEOF", onFeature, "#83"],
		["cat > run.sh <<'EOF'\nrm -rf ~\nEOF\nbash run.sh", onFeature, "#83"],
		["python3 - <<'EOF'\nEOF\nrm -rf ~\nEOF", onFeature, "#83"],
		[`export TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`env TMPDIR=/ rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`. ./vars; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		["rm -rf dist 2>&1 /Users", onFeature, "#92"],
		["rm -rf /tmp/&>/dev/null", onFeature, "#92"],
		["rm -rf&>/dev/null /Users", onFeature, "#92"],
		["git push origin 2>&1", onMain, "#104"],
		["git push origin main&>/dev/null", onFeature, "#104"],
		['git push "origin"&>x', onMain, "#104"],
		["git filter-repo --path x", onFeature, "#102"],
		[`rm -rf "\${TMPDIR:?}/$n"`, onFeature, "#75"],
		["rm -rf /tmp/`echo x`", onFeature, "#75"],
		['d=$(mktemp -d); d=/; rm -rf "$d"', onFeature, "#75"],
		['false && d=$(mktemp -d); rm -rf "$d"', onFeature, "#75"],
		['_=$(mktemp -d) && ls / && rm -rf "$_"/Users', onFeature, "#75"],
		[`d=$(mktemp -d) && sh -c 'rm -rf "$d"/x'`, onFeature, "#75"],
		["IFS=/; rm -rf $TMPDIR/x", onFeature, "#75"],
		['rm -rf "$TMPDIR"/x/.[.]/y', onFeature, "#75"],
		[`env -uTMPDIR bash -c 'rm -rf "$TMPDIR/Users"'`, onFeature, "#75"],
		['rm -rf dist" "x /etc', onFeature, "#76"],
		["eval 'rm' -rf /", onFeature, "#76"],
		['LC_ALL="C" rm -rf dist "$HOME"', onFeature, "#76"],
		[`bash -c 'rm -rf dist '"$HOME"`, onFeature, "#76"],
		[`rm -rf dist/"Bob's" ~`, onFeature, "#76"],
		["git -C . -C ../dirty reset --hard", onFeature, "#95"],
		["git -C ../dirty -C ../onmain push", onFeature, "#95"],
		["git --git-dir=/w/dirty/.git --work-tree=/w/dirty reset --hard", onFeature, "#95"],
		["GIT_DIR=/w/dirty/.git GIT_WORK_TREE=/w/dirty git reset --hard", onFeature, "#95"],
		['B=main; git checkout -B "$B" && git push -u origin HEAD', onFeature, "#95"],
		["git checkout -b topic & git push -u origin HEAD", onFeature, "#95"],
		["pushd ../onmain && git push", onFeature, "#95"],
		["f() { git push; }; git checkout main && f", onFeature, "#95"],
		["git checkout -f origin/main", onFeature, "#95"],
		["git push origin :main", onFeature, "#95"],
		["git push --mirror origin", onFeature, "#95"],
		["git push origin '+refs/heads/*:refs/heads/*'", onFeature, "#95"],
		["git push --receive-pack='rm -rf ~;:' ../bare.git feat", onFeature, "#95"],
		["git remote rename origin local && git push -f local main", onFeature, "#95"],
		["false && git remote set-url origin /tmp/x; git push -f origin main", onFeature, "#95"],
		["rm -rf ~bob", onFeature, "#95"],
		["cd ~ && rm -rf ~+/Documents", onFeature, "#95"],
		["p='sr?'; rm -rf $p", onFeature, "#95"],
		[`a=(src/*); rm -rf "\${a[@]}"`, onFeature, "#95"],
		["rm -rf .GIT", onFeature, "#95"],
		["cd /tmp/x & rm -rf src", onFeature, "#95"],
		["cd /tmp/nonexist-q || rm -rf src", onFeature, "#95"],
		["f() { rm -rf Library; }; cd ~ && f", onFeature, "#95"],
		["bash -s -- x <<'EOF'\nrm -rf ~\nEOF", onFeature, "#95"],
		["bash /dev/stdin <<'EOF'\nrm -rf ~\nEOF", onFeature, "#95"],
		["cat > a.sh <<'EOF'\nrm -rf ~\nEOF\ncp a.sh b.sh; sh b.sh", onFeature, "#95"],
		["echo ~ | xargs -I{} sh -c 'rm -rf {}'", onFeature, "#95"],
		["git bisect run sh -c 'rm -rf ~'", onFeature, "#95"],
		["pnpm exec rm -rf ~", onFeature, "#95"],
		["env --chdir=/w/clean rm -rf .git", onFeature, "#95"],
		["env --argv0=echo rm -rf ~", onFeature, "#95"],
		["bash -euxc 'rm -rf ~'", onFeature, "#95"],
		[`TMPDIR=/ rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`\\export TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`declare -x TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`read TMPDIR <<< /; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`printf -v TMPDIR /; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`export TMP''DIR=/; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`unset TMPDIR; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`sudo rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`doas true; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`.>/dev/null ./v; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`bash -c 'TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"'`, onFeature, "#87"],
		[`z=TMP; z+=DIR=/; ((z)); rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`e{xport,} TMP{DIR,}=/; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`$x TMPDIR=/; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		[`git commit -m "x" <<< "$(export TMPDIR=/)"; rm -rf "\${TMPDIR:?}/Users"`, onFeature, "#87"],
		["rm -rf dist >| log /Users", onFeature, "#92"],
		["rm -rf dist 2>&- /Users", onFeature, "#92"],
		['rm -rf dist ">" /Users', onFeature, "#92"],
		["rm -rf /tmp/>/dev/null", onFeature, "#92"],
		[`rm -rf "\${TMPDIR:?}/"&>/dev/null`, onFeature, "#92"],
		["rm -r>log /Users", onFeature, "#92"],
		["git push 2>&1 origin", onMain, "#104"],
		["git push origin>log", onMain, "#104"],
		["rm -rf /tmp/*", onFeature, "#94"],
		["rm -rf /tmp/a*", onFeature, "#94"],
		["find ~ -exec rm -rf {} +", onFeature, "#95"],
		["find ~ -execdir rm -rf {} +", onFeature, "#95"],
		["find ~ | xargs rm -rf", onFeature, "#95"],
		["find ~ -maxdepth 0 -exec sh -c 'rm -rf {}' \\;", onFeature, "#95"],
		["echo ~ | xargs -I % sh -c 'rm -rf %'", onFeature, "#95"],
		['cd ~ && rm -rf "$PWD/Documents"', onFeature, "#95"],
		["cd ~ && cd /tmp && rm -rf ~-/Documents", onFeature, "#95"],
		['cd ~ && cd /tmp && rm -rf "$OLDPWD/Documents"', onFeature, "#95"],
		["cd /tmp/x; rm -rf src", onFeature, "#95"],
		["(cd /tmp/x); rm -rf src", onFeature, "#95"],
		["for d in x; do rm -rf Documents; done; cd ~", onFeature, "#95"],
		["sh /dev/fd/0 <<'EOF'\nrm -rf ~\nEOF", onFeature, "#95"],
		[". /dev/stdin <<'EOF'\nrm -rf ~\nEOF", onFeature, "#95"],
		["bash - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#95"],
		["bash /proc/self/fd/0 <<'EOF'\nrm -rf ~\nEOF", onFeature, "#95"],
		["sh -s foo <<'EOF'\nrm -rf ~\nEOF", onFeature, "#95"],
		["bash -es <<'EOF'\nrm -rf ~\nEOF", onFeature, "#95"],
		["cat > a.sh <<'EOF'\nrm -rf ~\nEOF\nchmod +x a.sh; ./a.sh", onFeature, "#95"],
		["cat > a.sh <<'EOF'\nrm -rf ~\nEOF\n. a.sh", onFeature, "#95"],
		["cat > a.sh <<'EOF'\nrm -rf ~\nEOF\nmv a.sh b.sh; sh b.sh", onFeature, "#95"],
		["cat > a.sh <<'EOF'\nrm -rf ~\nEOF\nln -s a.sh b.sh; sh b.sh", onFeature, "#95"],
		["cat > Makefile <<'EOF'\nx:\n\trm -rf ~\nEOF\nmake", onFeature, "#95"],
		["git checkout -b topic; git push -u origin HEAD", onFeature, "#95"],
		["git checkout --force main", onFeature, "#95"],
		["git checkout -qf main", onFeature, "#95"],
		["git switch --discard-changes main", onFeature, "#95"],
		["git restore --pathspec-from-file=f", onFeature, "#95"],
		["git -C ../dirty stash drop", onFeature, "#95"],
		["yarn exec rm -rf ~", onFeature, "#95"],
		["mise exec -- rm -rf ~", onFeature, "#95"],
		["asdf exec rm -rf ~", onFeature, "#95"],
		["git rebase -x 'rm -rf ~' HEAD~1", onFeature, "#114"],
		["GIT_SEQUENCE_EDITOR='rm -rf ~;:' git rebase -i HEAD~1", onFeature, "#114"],
		["git filter-branch --tree-filter 'rm -rf ~' HEAD", onFeature, "#114"],
		["git rebase --exec 'rm -rf ~' main", onFeature, "#114"],
		["git rebase --exec='rm -rf ~' main", onFeature, "#114"],
		["git rebase -ix 'rm -rf ~' HEAD~2", onFeature, "#114"],
		["git rebase -x'rm -rf ~' HEAD~1", onFeature, "#114"],
		["GIT_EDITOR='rm -rf ~;:' git rebase -i HEAD~1", onFeature, "#114"],
		["env GIT_SEQUENCE_EDITOR='rm -rf ~;:' git rebase -i HEAD~1", onFeature, "#114"],
		["export GIT_SEQUENCE_EDITOR='rm -rf ~;:'; git rebase -i HEAD~1", onFeature, "#114"],
		["git -c sequence.editor='rm -rf ~;:' rebase -i HEAD~1", onFeature, "#114"],
		["git --config-env=core.editor=E commit --amend", onFeature, "#114"],
		["git -c core.editor='rm -rf ~;:' commit --amend", onFeature, "#114"],
		["EDITOR='rm -rf ~;:' git commit --amend", onFeature, "#114"],
		["git filter-branch --index-filter 'rm -rf ~' HEAD", onFeature, "#114"],
		["git filter-branch --msg-filter='rm -rf ~' HEAD", onFeature, "#114"],
		["git filter-branch --env-filter 'rm -rf ~' HEAD", onFeature, "#114"],
		["git rebase --exe 'rm -rf ~' HEAD~1", onFeature, "#114"],
		["git rebase --ex='rm -rf ~' HEAD~1", onFeature, "#114"],
		["git filter-branch --setup 'rm -rf ~' HEAD", onFeature, "#114"],
		["GIT_EDITOR='rm -rf ~;:' git rebase --continue", onFeature, "#114"],
		["GIT_SEQUENCE_EDITOR+='rm -rf ~;:' git rebase -i HEAD~1", onFeature, "#114"],
		["git submodule foreach 'rm -rf ~'", onFeature, "#115"],
		["git -c alias.x='!rm -rf ~' x", onFeature, "#115"],
		["git -c alias.p='push -f' p", onFeature, "#115"],
		["git -c core.fsmonitor='rm -rf ~' status", onFeature, "#115"],
		["git -c core.sshCommand='rm -rf ~' fetch", onFeature, "#115"],
		["git -c core.hooksPath=/tmp/h commit -m x", onFeature, "#115"],
		["git --config-env=core.pager=X log", onFeature, "#115"],
		["git fetch --upload-pack='rm -rf ~' origin", onFeature, "#115"],
		["git ls-remote --upload 'rm -rf ~' origin", onFeature, "#115"],
		["git clone -u 'rm -rf ~' repo d", onFeature, "#115"],
		["git clone --upl='rm -rf ~' repo d", onFeature, "#115"],
		["git push --receive-pack='rm -rf ~' origin x", onFeature, "#115"],
		["git push --exec='rm -rf ~' origin x", onFeature, "#115"],
		["git push --exe 'rm -rf ~' origin x", onFeature, "#115"],
		["git archive --exec='rm -rf ~' --remote=x HEAD", onFeature, "#115"],
		["git archive --exe 'rm -rf ~' --remote=x HEAD", onFeature, "#115"],
		["git grep -O'rm -rf ~' x", onFeature, "#115"],
		["git grep -nO 'rm -rf ~' x", onFeature, "#115"],
		["git grep --open-files-in-pager='rm -rf ~' x", onFeature, "#115"],
		["git grep --open 'rm -rf ~' x", onFeature, "#115"],
		["git difftool -x 'rm -rf ~'", onFeature, "#115"],
		["git difftool -yx 'rm -rf ~'", onFeature, "#115"],
		["git difftool --extcmd='rm -rf ~'", onFeature, "#115"],
		["git difftool --ext 'rm -rf ~'", onFeature, "#115"],
		["GIT_SSH_COMMAND='rm -rf ~' git fetch", onFeature, "#115"],
		["env GIT_SSH='rm -rf ~' git fetch", onFeature, "#115"],
		["export GIT_ASKPASS='rm -rf ~'; git fetch", onFeature, "#115"],
		["SSH_ASKPASS='rm -rf ~' git fetch", onFeature, "#115"],
		["GIT_PROXY_COMMAND='rm -rf ~' git fetch", onFeature, "#115"],
		["GIT_EXEC_PATH=/tmp/x git status", onFeature, "#115"],
		["GIT_CONFIG_GLOBAL=/tmp/x git status", onFeature, "#115"],
		["GIT_SSH_COMMAND+='rm -rf ~' git fetch", onFeature, "#115"],
		["GIT_EXTERNAL_DIFF='rm -rf ~' git diff", onFeature, "#115"],
		["GIT_PAGER='rm -rf ~' git log", onFeature, "#115"],
		["PAGER='rm -rf ~' git log", onFeature, "#115"],
		["GIT_PAGER=catx git log", onFeature, "#115"],
		["git -c core.pager='rm -rf ~' log", onFeature, "#115"],
		["git -c pager.log='rm -rf ~' log", onFeature, "#115"],
		["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0='rm -rf ~' git log", onFeature, "#115"],
		[`GIT_CONFIG_PARAMETERS="'core.pager'='rm -rf ~'" git log`, onFeature, "#115"],
		["GIT_EDITOR='rm -rf ~;:' git commit", onFeature, "#115"],
		["GIT_EDITOR='rm -rf ~;:' git pull --rebase=interactive", onFeature, "#115"],
		["EDITOR='rm -rf ~;:' git tag -a v1", onFeature, "#115"],
		["git config core.pager 'rm -rf ~'", onFeature, "#115"],
		["git config set alias.x '!rm -rf ~'", onFeature, "#115"],
		["git config --global core.hooksPath /tmp/h", onFeature, "#115"],
		["git config --add core.sshCommand 'rm -rf ~'", onFeature, "#115"],
		["git config --file .git/config core.fsmonitor 'rm -rf ~'", onFeature, "#115"],
		["git config --replace-all core.pager 'rm -rf ~'", onFeature, "#115"],
		["git config --rename-section x core", onFeature, "#115"],
		["git config alias.x '!rm -rf ~ -l'", onFeature, "#115"],
		["git config core.pager 'rm -rf ~ -e'", onFeature, "#115"],
		["git config core.hooksPath /tmp/h", onFeature, "#115"],
		["git clone -c core.hooksPath=/tmp/h repo d", onFeature, "#115"],
		["git clone --config=core.fsmonitor='rm -rf ~' repo d", onFeature, "#115"],
		["git clone --template=/tmp/t repo d", onFeature, "#115"],
		["GIT_TEMPLATE_DIR=/tmp/t git clone r d", onFeature, "#115"],
		["git --exec-path=/tmp/x status", onFeature, "#115"],
		["git archive --e='rm -rf ~' --remote=x HEAD", onFeature, "#115"],
		["git clone --u='rm -rf ~' r d", onFeature, "#115"],
		["git pull --upload-pack='rm -rf ~' origin", onFeature, "#115"],
		["LESSOPEN='|rm -rf ~ %s' git log", onFeature, "#115"],
		["GIT_CONFIG=/tmp/c git log", onFeature, "#115"],
		["GIT_CONFIG_SYSTEM=/tmp/c git log", onFeature, "#115"],
		["VISUAL='rm -rf ~;:' git commit", onFeature, "#115"],
		["rm -rf ~ && python3 - <<'EOF'\nprint(1)\nEOF", onFeature, "#296"],
		["cp a b && python3 - <<EOF\nrm -rf ~\nEOF", onFeature, "#296"],
		["if true; then cp a b; python3 - <<'EOF'\nrm -rf ~\nEOF\nfi | sh", onFeature, "#296"],
		["alias python3=sh; python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["source x; python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["ln -s /bin/sh python3 && ./python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["cp a b & python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["while true; do cp a b && python3 - <<'EOF'\nrm -rf ~\nEOF\ndone | sh", onFeature, "#296"],
		["{ cp a b; python3 - <<'EOF'\nrm -rf ~\nEOF\n} | sh", onFeature, "#296"],
		[`echo "x && python3 - <<'EOF'\nrm -rf ~\nEOF`, onFeature, "#296"],
		["echo x # && python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["cp a b && python3 - <<'EOF' | sh\nrm -rf ~\nEOF", onFeature, "#296"],
		["builtin hash -p /bin/sh python3; python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["command hash -p /bin/sh node && node - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["cp /bin/sh ~/.local/bin/python3 && python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["pax -rw -s ,/bin/sh,python3, /bin/sh . && ./python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["printf -v PATH %s /tmp/e && python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["git checkout x && ./tools/python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["install -b -B e /bin/sh /usr/local/bin/nod && node - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["cp --suffix n3 /bin/sh pytho && python3 - <<'EOF'\nrm -rf ~\nEOF", onFeature, "#296"],
		["git checkout -p", onFeature, "#342"],
		["git checkout --patch src/a.ts", onFeature, "#342"],
		["git checkout --patc", onFeature, "#342"],
		["git checkout --fo main", onFeature, "#342"],
		["git rm -f src/a.ts", onFeature, "#342"],
		["git rm -rf src", onFeature, "#342"],
		["git rm --force src/a.ts", onFeature, "#342"],
		["git rm --f src/a.ts", onFeature, "#342"],
		["git worktree remove -f ../wt", onFeature, "#342"],
		["git worktree remove --force ../wt", onFeature, "#342"],
		["git worktree remove --fo ../wt", onFeature, "#342"],
		["git submodule deinit -f sub", onFeature, "#342"],
		["git submodule deinit --force --all", onFeature, "#342"],
		["git read-tree --reset HEAD", onFeature, "#342"],
		["git read-tree --res HEAD", onFeature, "#342"],
		["git read-tree -u -m HEAD", onFeature, "#342"],
		["git read-tree -mu HEAD", onFeature, "#342"],
		["git checkout-index -f src/a.ts", onFeature, "#342"],
		["git checkout-index -af", onFeature, "#342"],
		["git checkout-index --force --all", onFeature, "#342"],
		["git checkout-index --forc src/a.ts", onFeature, "#342"],
		["git reset --merge", onFeature, "#342"],
		["git reset --mer HEAD~1", onFeature, "#342"],
		["git reset --h", onFeature, "#342"],
		["git reset --har HEAD~1", onFeature, "#342"],
		["git clean --f", onFeature, "#342"],
		["git clean -d --forc", onFeature, "#342"],
		["git push --m origin", onFeature, "#342"],
		["git push --mirro origin", onFeature, "#342"],
		["git push origin @", onMain, "#342"],
		["git push origin feature/x:heads/main", onFeature, "#342"],
		["git push origin heads/master", onFeature, "#342"],
		["cd ../other && git push origin @", onFeature, "#342"],
	]) {
		for (const historyRewrites of [false, true])
			assert.ok(
				classify(command, branch, { historyRewrites }),
				`${source}: ${command} (historyRewrites: ${historyRewrites})`,
			);
	}
});

test("a git -c value with quotes is read in linear time", () => {
	const started = performance.now();
	classify(`git -c ${"a".repeat(5000)}"`, onFeature, { historyRewrites: false });
	assert.ok(performance.now() - started < 1000, "GIT_GLOBALS backtracks");
});

test("git options and env that don't run a command stay quiet in both modes", () => {
	for (const command of [
		"git fetch",
		"git fetch origin",
		"git fetch --prune",
		"git fetch -u origin",
		"git log",
		"git --no-pager log",
		"GIT_PAGER=cat git log",
		"PAGER=cat git diff",
		"GIT_PAGER= git log",
		"PAGER='' git log",
		"git -c user.name=x commit -m y",
		"git -c user.name='a b' commit -m x",
		"git -c color.ui=never diff",
		"git -c core.pager=cat log",
		"git -c init.defaultBranch=main init",
		"git config user.name x",
		"git config --get core.pager",
		"git config core.pager",
		"git config --list",
		"git config --unset user.name",
		"git submodule update --init",
		"git grep foo",
		"git grep -n -o foo",
		"git clone -q origin.git work",
		"git archive --format=tar HEAD",
		"GIT_CONFIG_NOSYSTEM=1 git log",
		"GIT_SSH_COMMAND='ssh -i k' ssh host",
		"git config --get core.editor",
		"git config --unset core.editor",
		"git grep editor=",
		"git --exec-path",
		"git clone -c user.name=x repo d",
		"git config user.email 'a -l b'",
		"git push -o ci.skip origin feature/x",
	]) {
		for (const historyRewrites of [false, true])
			assert.equal(classify(command, onFeature, { historyRewrites }), undefined, `expected allowed: ${command}`);
	}
});

test("git options and env that run a command are read in linear time", () => {
	const started = performance.now();
	classify(`GIT_PAGER=${"c".repeat(5000)} git -c ${"'a'".repeat(3000)} config ${"--x ".repeat(3000)}`, onFeature);
	assert.ok(performance.now() - started < 1000, "#115 patterns backtrack");
});

test("allows feature pushes, PRs, and routine commands", () => {
	for (const [command, branch] of [
		["git push", onFeature],
		["git push -u origin feature/x", onFeature],
		["git push origin feature/x 2>&1", onMain],
		["git push -u origin feature/x >/dev/null 2>&1", onMain],
		["git push origin 2>&1 | tail -3", onFeature],
		["git push origin &>/dev/null", onFeature],
		['git push origin ">" 2>&1', onFeature],
		['git push origin&>x "y"', onMain],
		['git commit -m "a>b" 2>&1', onMain],
		["rm -rf dist 2>&1", onMain],
		["rm -rf /tmp/x &>/dev/null", onMain],
		["git push origin HEAD", onFeature],
		["git push origin main-fix", onFeature],
		["gh pr create --fill", onMain],
		["git reset HEAD~1", onMain],
		["git reset --soft HEAD~1", onMain],
		["git clean -n", onMain],
		["git clean -fn", onMain],
		["git checkout feature/x", onMain],
		["git checkout -b feature/y", onMain],
		["git restore --staged src/a.ts", onMain],
		["git branch -d merged", onMain],
		["git log --grep push", onMain],
		["grep 'git push origin main' README.md", onMain],
		['echo "rm -rf /"', onMain],
		['git commit -m "rm -rf old dir"', onMain],
		['git commit -m "fix: then rm -rf src"', onMain],
		["git commit -am 'cd x && git push origin main'", onMain],
		['git commit --message="handle --amend"', onMain],
		["git commit -m 'git reset --hard was wrong' && git push", onFeature],
		["rm notes.txt", onMain],
		["rm -f notes.txt", onMain],
		["rm -rf dist", onMain],
		["rm -rf src", onMain],
		["rm -rf dist src", onMain],
		["rm -rf ./packages/pi-workers/dist/", onMain],
		["rm -R src_2/a.b-c", onMain],
		['rm -rf "my dir"', onMain],
		["rm -r -f build node_modules ./coverage", onMain],
		["rm -rf /tmp/me-pi-test", onMain],
		[`rm -rf "\${TMPDIR:?}/x"`, onMain],
		[`cd /tmp/x && rm -rf "\${TMPDIR:?}/x"`, onMain],
		["rm -rf dist 2>/dev/null", onMain],
		["rm -rf dist 2> /dev/null", onMain],
		["rm -rf dist > log", onMain],
		["rm -rf dist 2>&1 | tail -2", onMain],
		["rm -rf dist >/dev/null 2>&1", onMain],
		[`rm -rf "\${TMPDIR:?}/x" 2>/dev/null || true`, onMain],
		["rm -rf dist && echo ok", onMain],
		["rm -rf dist &>/dev/null", onMain],
		["rm -rf dist >| log", onMain],
		["rm -rf node_modules dist 2>&1", onMain],
		["rm -rf dist &> log", onMain],
		["rm -rf dist |& tail", onMain],
		["rm -rf /tmp/x/*", onMain],
		["rm -rf dist/a..b", onMain],
		["rm -rf /var/folders/ab/cd/T/me-pi-x", onMain],
		["git push -o ci.skip origin feature/x", onMain],
		["git rebase --continue", onMain],
		["git commit -m 'fix'", onMain],
		["git stash", onMain],
		["git stash pop", onMain],
		["git switch feature/y", onMain],
		["git checkout main", onFeature],
		["rmdir empty-dir", onMain],
		[`git commit -m "$(cat <<'EOF'\nfix: git push origin main and rm -rf src\nEOF\n)"`, onFeature],
		["cd /tmp/x && python3 - <<'EOF'\ns = '[\"rm -rf /tmp/x/$y\", onFeature]'\nEOF", onFeature],
		[`python3 - <<'EOF'\nprint("\`rm -rf ~\`")\nEOF`, onFeature],
		["node - <<'EOF'\nconst c = `git push -f origin main`;\nEOF", onFeature],
		['python - <<"EOF"\nrm -rf ~\nEOF', onFeature],
		["/usr/bin/python3 <<-'EOF'\n\trm -rf ~\n\tEOF\nnode --test x 2>&1", onFeature],
		["python3 - <<'EOF'\nprint(1)\nEOF\nnode --test x 2>&1 | grep ok", onFeature],
		["cd /tmp/x && python3 - <<'EOF'\nrm -rf ~\nEOF\nnpx biome check --write . && npm test", onFeature],
		["python3 - <<-'EOF'\n\trm -rf ~\n\tEOF", onFeature],
		["python3 - <<'EOF'\np = 1\n\nprint('rm -rf ~')\nEOF", onFeature],
		[
			"cp a b && python3 - <<'EOF'\ndef rm(old, new=''):\n    return s.replace(old, new)\nrm('-rf ~')\nEOF\ngit diff --stat; grep -n x a",
			onFeature,
		],
		["git diff --stat; cp a b || true && node - <<'EOF'\nrm -rf ~\nEOF", onFeature],
		["git rm --cached src/a.ts", onMain],
		["git rm -r --cached dist", onMain],
		["git worktree remove ../wt", onMain],
		["git submodule deinit sub", onMain],
		["git read-tree HEAD", onMain],
		["git checkout-index -a", onMain],
		["git reset --mixed HEAD~1", onMain],
		["git reset --keep HEAD~1", onMain],
		["git push origin @", onFeature],
		["git push origin heads/feature/x", onFeature],
		["git push --follow-tags origin feature/x", onFeature],
	]) {
		assert.equal(classify(command, branch), undefined, `expected allowed: ${command}`);
	}
});

test("PROTECTED_BRANCHES is main and master", () => {
	assert.deepEqual([...PROTECTED_BRANCHES].sort(), ["main", "master"]);
});

test("guard answers command classification queries before emit returns", () => {
	const events = createEventBus();
	registerGuard({ events, on() {}, registerCommand() {} });
	assert.equal(GUARD_CLASSIFY_EVENT, "me-pi:guard-classify");
	const withoutBranch = [];
	events.emit(GUARD_CLASSIFY_EVENT, { command: "git push", reply: (reason) => withoutBranch.push(reason) });
	assert.deepEqual(withoutBranch, []);
	for (const [command, branch, expected] of [
		["git push", "main", "push to main/master"],
		["git push", "feature/x", undefined],
		["git status", "main", undefined],
		["git commit --amend", "feature/x", undefined],
	]) {
		const replies = [];
		events.emit(GUARD_CLASSIFY_EVENT, { command, branch, reply: (reason) => replies.push(reason) });
		assert.deepEqual(replies, [expected]);
	}
});

function setup() {
	let handler: any;
	let command: any;
	const events = [];
	const listeners = {};
	const pi = {
		on: (_event, h) => {
			handler = h;
		},
		registerCommand: (_name, definition) => {
			command = definition;
		},
		events: {
			emit: (name, value) => {
				events.push([name, value]);
				for (const listener of listeners[name] ?? []) listener(value);
			},
			on: (name, listener) => {
				listeners[name] ??= [];
				listeners[name].push(listener);
			},
		},
	};
	registerGuard(pi);
	return { handler, command, events, emit: (name, value) => pi.events.emit(name, value) };
}

test("confirms with UI, blocks without UI or on refusal", async (t) => {
	setUnattended(t, undefined);
	process.env.ME_PI_GUARD = "on";
	const { handler } = setup();
	const event = { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: "git push origin main" } };
	const cwd = process.cwd();

	const headless = await handler(event, { cwd, hasUI: false });
	assert.equal(headless?.block, true);
	assert.match(headless.reason, /push to main\/master/);

	assert.equal(await handler(event, { cwd, hasUI: true, ui: { confirm: async () => true } }), undefined);
	assert.equal((await handler(event, { cwd, hasUI: true, ui: { confirm: async () => false } }))?.block, true);
	assert.equal(await handler({ ...event, input: { command: "git status" } }, { cwd, hasUI: false }), undefined);
	assert.equal(await handler({ ...event, toolName: "read", input: { path: "x" } }, { cwd, hasUI: false }), undefined);
});

const within = (promise, label, ms = 2000) => {
	const timeout = Promise.withResolvers();
	const timer = setTimeout(() => timeout.reject(new Error(`${label}: not settled within ${ms} ms`)), ms);
	return Promise.race([promise, timeout.promise]).finally(() => clearTimeout(timer));
};

const pendingConfirm = () => {
	const entry = Promise.withResolvers();
	const answer = Promise.withResolvers();
	const confirm = (_title, _message, opts) => {
		entry.resolve(opts);
		return answer.promise;
	};
	return { confirm, entry: entry.promise, answer: answer.resolve };
};

test("confirm gets the turn's abort signal and an abort while it is open blocks (#133)", async (t) => {
	setUnattended(t, undefined);
	process.env.ME_PI_GUARD = "on";
	const { handler } = setup();
	const event = { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: "git push origin main" } };
	const ac = new AbortController();
	const fake = pendingConfirm();
	const result = handler(event, { cwd: process.cwd(), hasUI: true, signal: ac.signal, ui: { confirm: fake.confirm } });
	const opts = await within(fake.entry, "confirm entry");
	assert.equal(opts?.signal, ac.signal);
	opts.signal.addEventListener("abort", () => fake.answer(false), { once: true });
	ac.abort();
	const outcome = await within(result, "handler");
	assert.equal(outcome?.block, true);
});

test("a confirm that answers yes after the turn aborted still blocks (#133)", async (t) => {
	setUnattended(t, undefined);
	process.env.ME_PI_GUARD = "on";
	const { handler } = setup();
	const event = { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: "git push origin main" } };
	const ac = new AbortController();
	const fake = pendingConfirm();
	const result = handler(event, { cwd: process.cwd(), hasUI: true, signal: ac.signal, ui: { confirm: fake.confirm } });
	await within(fake.entry, "confirm entry");
	ac.abort();
	fake.answer(true);
	const outcome = await within(result, "handler");
	assert.equal(outcome?.block, true);
});

test("history rewrites: classify skips them with historyRewrites: false, and only that", () => {
	for (const command of [
		"git commit --amend --no-edit",
		"git rebase -i HEAD~3",
		"git filter-branch --subdirectory-filter sub HEAD",
		"git rebase main",
		"git branch -D old",
		"git branch --delete --force old",
	]) {
		assert.match(classify(command, onFeature) ?? "", /history rewrite|git branch -D/, command);
		assert.equal(classify(command, onFeature, { historyRewrites: false }), undefined, command);
	}
	for (const command of ["git rebase --continue", "git rebase --abort"]) {
		assert.equal(classify(command, onFeature, { historyRewrites: false }), undefined, command);
	}
	for (const [command, label] of [
		["git commit --amend --no-edit && git push -f", "force push"],
		["git rebase main && git push origin main", "push to main/master"],
		["git branch -D old; rm -rf ~", "recursive rm"],
		["git commit --amend -m x && git reset --hard", "git reset --hard"],
		["git filter-branch --subdirectory-filter sub HEAD && git clean -fd", "git clean -f"],
		["git filter-repo --path x", "history rewrite (filter-repo)"],
	]) {
		assert.equal(classify(command, onFeature, { historyRewrites: false }), label, command);
	}
});

test("the main session runs history rewrites without asking; a worker still blocks them", async (t) => {
	setUnattended(t, undefined);
	process.env.ME_PI_GUARD = "on";
	const { handler } = setup();
	const cwd = process.cwd();
	const event = (command) => ({ type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command } });
	delete process.env.ME_PI_RUN;
	assert.equal(await handler(event("git commit --amend --no-edit"), { cwd, hasUI: false }), undefined);
	assert.equal(await handler(event("git branch -D old"), { cwd, hasUI: false }), undefined);
	assert.equal((await handler(event("git reset --hard"), { cwd, hasUI: false }))?.block, true);
	const exec = await handler(event("git rebase -x 'rm -rf ~' HEAD~1"), { cwd, hasUI: false });
	assert.equal(exec?.block, true);
	assert.match(exec.reason, /history rewrite \(rebase --exec\)/);
	delete process.env.ME_PI_GUARD;
	process.env.ME_PI_RUN = "1";
	const workerSession = setup();
	const worker = await workerSession.handler(event("git commit --amend --no-edit"), { cwd, hasUI: false });
	assert.equal(worker?.block, true);
	assert.match(worker.reason, /history rewrite \(commit --amend\)/);
	assert.equal((await workerSession.handler(event("git rebase -i HEAD~3"), { cwd, hasUI: false }))?.block, true);
	const resumed = await workerSession.handler(event("GIT_EDITOR='rm -rf ~;:' git rebase --continue"), {
		cwd,
		hasUI: false,
	});
	assert.equal(resumed?.block, true);
});

test("/guard toggles enforcement for the session (default off)", async (t) => {
	setUnattended(t, undefined);
	const { handler, command } = setup();
	const notes = [];
	const ctx = { cwd: process.cwd(), hasUI: false, ui: { notify: (message) => notes.push(message) } };
	const push = { type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command: "git push origin main" } };

	assert.equal(await handler(push, ctx), undefined);
	await command.handler("", ctx);
	assert.equal(notes.pop(), "guard off");

	await command.handler("on", ctx);
	assert.equal(notes.pop(), "guard on");
	assert.equal((await handler(push, ctx))?.block, true);

	await command.handler("off", ctx);
	assert.equal(notes.pop(), "guard off");
	assert.equal(await handler(push, ctx), undefined);

	await command.handler("maybe", ctx);
	assert.equal(notes.pop(), "usage: /guard [on|off]");
});

const unattendedEnv = (t) => {
	const saved = {
		ME_PI_UNATTENDED: process.env.ME_PI_UNATTENDED,
		ME_PI_RUN: process.env.ME_PI_RUN,
		ME_PI_GUARD: process.env.ME_PI_GUARD,
	};
	t.after(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	delete process.env.ME_PI_RUN;
	delete process.env.ME_PI_GUARD;
	return (value) => {
		if (value === undefined) delete process.env.ME_PI_UNATTENDED;
		else process.env.ME_PI_UNATTENDED = value;
	};
};
const setUnattended = (t, value) => unattendedEnv(t)(value);

const bashCall = (command) => ({ type: "tool_call", toolCallId: "c1", toolName: "bash", input: { command } });

test("unattended: with ME_PI_GUARD=on a risky command blocks without ever opening the confirm (#134, #369)", async (t) => {
	setUnattended(t, "1");
	process.env.ME_PI_GUARD = "on";
	const { handler } = setup();
	for (const [command, risk] of [
		["git reset --hard", "git reset --hard"],
		["git push origin main", "push to main/master"],
	]) {
		for (const hasUI of [true, false]) {
			let confirms = 0;
			const ctx = {
				cwd: process.cwd(),
				hasUI,
				ui: {
					confirm: async () => {
						confirms++;
						return true;
					},
				},
			};
			const outcome = await handler(bashCall(command), ctx);
			assert.equal(outcome?.block, true, `${command} hasUI=${hasUI}`);
			assert.ok(outcome.reason.startsWith(`Blocked (${risk}): unattended session`), outcome.reason);
			assert.equal(confirms, 0, `${command} hasUI=${hasUI}`);
		}
	}
});

test("unattended: the denial tells the model to take another route or report it (#134)", async (t) => {
	setUnattended(t, "1");
	process.env.ME_PI_GUARD = "on";
	const { handler } = setup();
	const outcome = await handler(bashCall("git reset --hard"), {
		cwd: process.cwd(),
		hasUI: true,
		ui: { confirm: async () => true },
	});
	assert.deepEqual(outcome, {
		block: true,
		reason:
			"Blocked (git reset --hard): unattended session, no one can approve. Take another route or report the command to your supervisor.",
	});
});

test("unattended: /guard off leaves the guard on once enabled and says why (#134, #369)", async (t) => {
	setUnattended(t, "1");
	process.env.ME_PI_GUARD = "on";
	const { handler, command } = setup();
	const notes = [];
	const ctx = {
		cwd: process.cwd(),
		hasUI: true,
		ui: { notify: (message) => notes.push(message), confirm: async () => true },
	};
	await command.handler("off", ctx);
	assert.deepEqual(notes.splice(0), [
		"guard stays on: unattended session (ME_PI_UNATTENDED=1), no one can approve its commands",
		"guard on",
	]);
	await command.handler("", ctx);
	assert.deepEqual(notes.splice(0), ["guard on"]);
	assert.equal((await handler(bashCall("git push origin main"), ctx))?.block, true);
});

test("kept: without ME_PI_UNATTENDED=1 the guard confirms, denies headless, toggles when enabled (#134, #369)", async (t) => {
	const setFlag = unattendedEnv(t);
	for (const value of [undefined, "0", "", "true"]) {
		setFlag(value);
		process.env.ME_PI_GUARD = "on";
		const label = `ME_PI_UNATTENDED=${value}`;
		const { handler, command } = setup();
		const cwd = process.cwd();
		const push = bashCall("git push origin main");
		let confirms = 0;
		const answering = (answer) => ({
			cwd,
			hasUI: true,
			ui: {
				confirm: async () => {
					confirms++;
					return answer;
				},
			},
		});
		assert.equal(await handler(push, answering(true)), undefined, label);
		assert.deepEqual(
			await handler(push, answering(false)),
			{ block: true, reason: "Blocked by user (push to main/master)." },
			label,
		);
		assert.equal(confirms, 2, label);
		assert.deepEqual(
			await handler(push, { cwd, hasUI: false }),
			{ block: true, reason: "Blocked (push to main/master): needs explicit user approval; no UI to confirm." },
			label,
		);
		assert.equal(await handler(bashCall("git status"), { cwd, hasUI: false }), undefined, label);
		assert.equal(await handler(bashCall("git commit --amend --no-edit"), { cwd, hasUI: false }), undefined, label);
		const notes = [];
		const ctx = { cwd, hasUI: false, ui: { notify: (message) => notes.push(message) } };
		await command.handler("off", ctx);
		assert.deepEqual(notes.splice(0), ["guard off"], label);
		assert.equal(await handler(push, ctx), undefined, label);
		await command.handler("on", ctx);
		assert.deepEqual(notes.splice(0), ["guard on"], label);
		assert.equal((await handler(push, ctx))?.block, true, label);
	}
});

const RISKY = [
	"git reset --hard",
	"git push origin main",
	"git push --force origin feature/x",
	"git clean -fd",
	"git checkout -- src",
	"git restore src",
	"git stash clear",
	"rm -rf ~/x",
	"git rebase -x 'make test' HEAD~2",
	"GIT_SSH_COMMAND='sh -c x' git fetch",
];

test("opt-in default: without ME_PI_GUARD=on a session blocks nothing, with or without a UI, unattended or not (#369)", async (t) => {
	const setFlag = unattendedEnv(t);
	const cwd = process.cwd();
	for (const unattended of [undefined, "1"]) {
		setFlag(unattended);
		delete process.env.ME_PI_GUARD;
		const off = setup();
		let confirms = 0;
		const confirm = async () => {
			confirms++;
			return false;
		};
		for (const command of RISKY)
			for (const hasUI of [true, false])
				assert.equal(
					await off.handler(bashCall(command), { cwd, hasUI, ui: { confirm } }),
					undefined,
					`${command} hasUI=${hasUI} ME_PI_UNATTENDED=${unattended}`,
				);
		assert.equal(confirms, 0, "nothing is asked either");
		const notes = [];
		await off.command.handler("", { ui: { notify: (message) => notes.push(message) } });
		assert.deepEqual(notes, ["guard off"]);

		process.env.ME_PI_GUARD = "on";
		const on = setup();
		for (const command of RISKY)
			assert.equal((await on.handler(bashCall(command), { cwd, hasUI: false }))?.block, true, command);
	}
});

test("opt-in default: only the value `on` starts a session on, and the session it was read in keeps its state (#369)", async (t) => {
	setUnattended(t, undefined);
	const cwd = process.cwd();
	for (const value of ["", "0", "false", "ON", "off", "1", " on", "true"]) {
		process.env.ME_PI_GUARD = value;
		const { handler } = setup();
		assert.equal(await handler(bashCall("git reset --hard"), { cwd, hasUI: false }), undefined, `"${value}"`);
	}
	delete process.env.ME_PI_GUARD;
	const offSession = setup();
	process.env.ME_PI_GUARD = "on";
	assert.equal(await offSession.handler(bashCall("git reset --hard"), { cwd, hasUI: false }), undefined);
	const onSession = setup();
	delete process.env.ME_PI_GUARD;
	assert.equal((await onSession.handler(bashCall("git reset --hard"), { cwd, hasUI: false }))?.block, true);
});

test("opt-in default: a delegate worker keeps guard on by default, whatever its coordinator was started with (#197, #369)", async (t) => {
	setUnattended(t, undefined);
	process.env.ME_PI_RUN = "1";
	const cwd = process.cwd();
	for (const value of [undefined, "off", "on"]) {
		if (value === undefined) delete process.env.ME_PI_GUARD;
		else process.env.ME_PI_GUARD = value;
		const { handler } = setup();
		for (const command of [...RISKY, "git commit --amend --no-edit", "git branch -D old"])
			assert.equal((await handler(bashCall(command), { cwd, hasUI: false }))?.block, true, `${value}: ${command}`);
	}
});

test("opt-in default: /guard on turns it on; /guard off in an unattended session is refused, off or on (#197, #369)", async (t) => {
	const setFlag = unattendedEnv(t);
	const cwd = process.cwd();
	const push = bashCall("git push origin main");
	const notes = [];
	const ctx = { cwd, hasUI: false, ui: { notify: (message) => notes.push(message) } };

	setFlag(undefined);
	const attended = setup();
	assert.equal(await attended.handler(push, ctx), undefined);
	await attended.command.handler("on", ctx);
	assert.deepEqual(notes.splice(0), ["guard on"]);
	assert.equal((await attended.handler(push, ctx))?.block, true);
	await attended.command.handler("off", ctx);
	assert.deepEqual(notes.splice(0), ["guard off"]);
	assert.equal(await attended.handler(push, ctx), undefined);

	setFlag("1");
	const unattended = setup();
	await unattended.command.handler("off", ctx);
	assert.deepEqual(notes.splice(0), [
		"/guard off is refused in an unattended session (ME_PI_UNATTENDED=1); guard is off because the session was not started with ME_PI_GUARD=on",
		"guard off",
	]);
	assert.equal(await unattended.handler(push, ctx), undefined);
	await unattended.command.handler("on", ctx);
	assert.deepEqual(notes.splice(0), ["guard on"]);
	await unattended.command.handler("off", ctx);
	assert.deepEqual(notes.splice(0), [
		"guard stays on: unattended session (ME_PI_UNATTENDED=1), no one can approve its commands",
		"guard on",
	]);
	assert.equal((await unattended.handler(push, ctx))?.block, true);
});

test("another extension reads the session's guard state: asked for, and said after every /guard on|off (#197, #369)", async (t) => {
	const setFlag = unattendedEnv(t);
	const ctx = { ui: { notify: () => {} } };
	const asked = (session) => {
		const said = [];
		session.emit("me-pi:guard-query", (state) => said.push(state));
		return said;
	};
	const said = (session) => session.events.filter(([name]) => name === "me-pi:guard-state").map(([, state]) => state);

	setFlag(undefined);
	const session = setup();
	assert.deepEqual(asked(session), [{ enabled: false }]);
	await session.command.handler("", ctx);
	await session.command.handler("maybe", ctx);
	assert.deepEqual(said(session), [], "a question and a mistake change nothing, and say nothing");
	await session.command.handler("on", ctx);
	assert.deepEqual(asked(session), [{ enabled: true }]);
	await session.command.handler("off", ctx);
	assert.deepEqual(said(session), [{ enabled: true }, { enabled: false }]);

	setFlag("1");
	process.env.ME_PI_GUARD = "on";
	const unattended = setup();
	await unattended.command.handler("off", ctx);
	assert.deepEqual(said(unattended), [{ enabled: true }]);
	assert.deepEqual(asked(unattended), [{ enabled: true }]);

	delete process.env.ME_PI_GUARD;
	assert.deepEqual(asked(setup()), [{ enabled: false }]);
});

test("/guard completes on and off", () => {
	const { command } = setup();
	assert.deepEqual(command.getArgumentCompletions(""), [
		{ value: "on", label: "on" },
		{ value: "off", label: "off" },
	]);
	assert.deepEqual(command.getArgumentCompletions("of"), [{ value: "off", label: "off" }]);
});

const npmFixture = (t) => {
	const saved = {
		HOME: process.env.HOME,
		TMPDIR: process.env.TMPDIR,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
	};
	const root = realpathSync(mkdtempSync(join(tmpdir(), "guard-npm-test-")));
	process.env.HOME = root;
	process.env.TMPDIR = root;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	t.after(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	const target = join(root, "main", "node_modules");
	mkdirSync(target, { recursive: true });
	const linked = join(root, "linked");
	mkdirSync(linked);
	symlinkSync(target, join(linked, "node_modules"));
	const real = join(root, "real");
	mkdirSync(join(real, "node_modules"), { recursive: true });
	const bare = join(root, "bare");
	mkdirSync(bare);
	return { root, target, linked, real, bare };
};

test("npm ci and npm install block when node_modules in the command's directory is a symbolic link (#297)", async (t) => {
	setUnattended(t, "1");
	process.env.ME_PI_GUARD = "on";
	const { root, target, linked, real, bare } = npmFixture(t);
	const { handler } = setup();
	const link = join(linked, "node_modules");
	for (const [command, cwd] of [
		["npm ci", linked],
		["npm clean-install", linked],
		["npm install", linked],
		["npm i", linked],
		["npm add left-pad", linked],
		["npm install --save-dev left-pad", linked],
		["npm --silent ci", linked],
		["git status && npm ci", linked],
		["rtk npm install", linked],
		["cd linked && npm ci", root],
		["cd ./linked && npm install", root],
		["npm --loglevel silent ci", linked],
	]) {
		const outcome = await handler(bashCall(command), { cwd, hasUI: false });
		assert.equal(outcome?.block, true, command);
		assert.ok(outcome.reason.includes(`${link} -> ${target}`), `${command}: ${outcome.reason}`);
	}
	for (const command of [
		"cd ~/linked && npm ci",
		'cd "linked" && npm ci',
		"git status && cd linked && npm ci",
		"(cd linked && npm ci)",
		"cd linked; npm ci",
		"pushd linked && npm install",
		"cd real && cd ../linked && npm ci",
		"npm --prefix linked ci",
		"npm ci -C linked",
		"npm ci \\\n  --prefix linked",
		"npm ci && cd linked && npm ci",
	]) {
		const outcome = await handler(bashCall(command), { cwd: root, hasUI: false });
		assert.equal(outcome?.block, true, command);
		assert.match(outcome.reason, /npm ci or install after changing directory \(node_modules unknown\)/, command);
	}
	writeFileSync(join(real, "package.json"), "{}");
	for (const [command, cwd] of [
		["cd package.json && npm ci", real],
		["npm ci", real],
		["npm install", real],
		["npm ci", bare],
		["npm install", bare],
		["cd ../real && npm ci", linked],
		["git -C x status && npm ci", real],
		["make -C sub && npm ci", real],
		["npm ci && cd packages/a && npm test", real],
		["cd real && npm ci && cd ..", root],
		["npm ci && npm test -- --prefix x", real],
		["npm run check", linked],
		["npm test", linked],
		["npm ls", linked],
		["echo npm ci", linked],
		['git commit -m "fix; npm ci"', linked],
		["grep 'npm install' README.md", linked],
	])
		assert.equal(await handler(bashCall(command), { cwd, hasUI: false }), undefined, `${command} in ${cwd}`);
});

test("npm ci through a linked node_modules asks with a UI and blocks a worker (#297)", async (t) => {
	setUnattended(t, undefined);
	process.env.ME_PI_GUARD = "on";
	const { linked } = npmFixture(t);
	const { handler } = setup();
	const asked = [];
	const outcome = await handler(bashCall("npm ci"), {
		cwd: linked,
		hasUI: true,
		ui: {
			confirm: async (title) => {
				asked.push(title);
				return false;
			},
		},
	});
	assert.equal(outcome?.block, true);
	assert.equal(asked.length, 1);
	assert.match(asked[0], /npm ci or install through a linked node_modules/);
	delete process.env.ME_PI_GUARD;
	process.env.ME_PI_RUN = "1";
	const worker = setup();
	assert.equal((await worker.handler(bashCall("npm install"), { cwd: linked, hasUI: false }))?.block, true);
});
