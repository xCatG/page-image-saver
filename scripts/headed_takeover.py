#!/usr/bin/env python3
"""Run the extension's own catalog take-over in a dedicated Linux Chromium profile."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile

from playwright.sync_api import Error as PlaywrightError, sync_playwright


DEFAULT_EXTENSION = Path(__file__).resolve().parents[1]
DEFAULT_PROFILE = Path("~/.cache/page-image-saver/takeover-profile")
DISCOVERY = "page-image-saver-discovery/v1"
SEEDS = "page-image-saver-listing-seeds/v1"


class RunError(Exception):
    pass


def positive_integer(value):
    number = int(value)
    if not 1 <= number <= 2**53 - 1:
        raise argparse.ArgumentTypeError("expected a positive safe integer")
    return number


def parse_args(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extension", type=Path, default=DEFAULT_EXTENSION)
    parser.add_argument("--profile", type=Path, default=DEFAULT_PROFILE)
    parser.add_argument("--receiver-url", required=True)
    token = parser.add_mutually_exclusive_group(required=True)
    token.add_argument("--token-file", type=Path)
    token.add_argument("--token-env", metavar="NAME")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--queue", type=Path)
    source.add_argument("--listing-seeds", type=Path)
    parser.add_argument("--max-products", type=positive_integer)
    parser.add_argument("--status-file", type=Path, required=True)
    parser.add_argument("--log-file", type=Path, required=True)
    return parser.parse_args(argv)


class Progress:
    def __init__(self, status, log):
        self.status = status
        self.log = log
        self.token = ""
        self.previous = None

    def write(self, line, **details):
        if self.token:
            line = line.replace(self.token, "[redacted]")
            for key in ("reason", "last_product_error"):
                if details.get(key):
                    details[key] = details[key].replace(self.token, "[redacted]")
            if details.get("failed_products"):
                details["failed_products"] = json.loads(
                    json.dumps(details["failed_products"]).replace(self.token, "[redacted]"))
        line = " ".join(line.splitlines())
        event = {"status": line, **details}
        if event == self.previous:
            return
        self.previous = event
        with self.log.open("a", encoding="utf-8") as stream:
            stamp = datetime.now(timezone.utc).isoformat()
            stream.write(json.dumps({"time": stamp, **event}) + "\n")
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.status.parent,
                                prefix=".pis-status-", delete=False) as stream:
            stream.write(line + "\n")
        os.replace(stream.name, self.status)


def read_source(args, extension):
    path = (args.queue or args.listing_seeds).expanduser()
    raw = path.read_bytes()
    report = json.loads(raw)
    expected = DISCOVERY if args.queue else SEEDS
    if not isinstance(report, dict) or report.get("format") != expected:
        raise RunError(f"expected a {expected} file")
    domain = report.get("site")
    if not isinstance(domain, str) or not re.fullmatch(r"[a-z0-9.-]+", domain) or ".." in domain:
        raise RunError("input must name a configured site")
    config_path = extension / "site_config" / f"{domain}.json"
    config_domain = domain
    if not config_path.is_file() and domain.startswith("www."):
        config_domain = domain[4:]
        config_path = extension / "site_config" / f"{config_domain}.json"
    if not config_path.is_file():
        raise RunError(f"no packaged site config for {domain}")
    config = json.loads(config_path.read_bytes())
    if config.get("domain") != config_domain:
        raise RunError("site config domain does not match the input")
    config["domain"] = domain
    interval = config.get("takeover", {}).get("intervalMs", 9000)
    if isinstance(interval, (int, float)) and interval < 9000:
        raise RunError("site config specifies take-over pacing faster than 9 seconds")
    if args.listing_seeds and not config.get("listing", {}).get("endCheck"):
        raise RunError("listing-seeds discovery requires a configured end check")
    return config, {"report": report, "sha256": hashlib.sha256(raw).hexdigest()}


def set_profile_state(lock, state):
    lock.seek(0)
    lock.truncate()
    lock.write(state + "\n")
    lock.flush()
    os.fsync(lock.fileno())


@contextmanager
def lock_profile(profile):
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    marker = profile / ".pis-headed-takeover"
    if not marker.exists() and any(profile.iterdir()):
        raise RunError("use an empty directory or an existing headed take-over profile")
    with marker.open("a+", encoding="utf-8") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RunError("profile is already in use by a headed take-over") from None
        lock.seek(0)
        state = lock.read().strip()
        if state not in ("", "idle"):
            raise RunError("profile has an interrupted take-over. Inspect it manually or use a fresh profile.")
        if not state and any(entry != marker for entry in profile.iterdir()):
            raise RunError("use an empty directory or an existing headed take-over profile")
        set_profile_state(lock, "idle")
        yield lock


def launch_context(chromium, extension, profile):
    return chromium.launch_persistent_context(
        profile, channel="chromium", headless=False,
        args=[f"--disable-extensions-except={extension}", f"--load-extension={extension}"],
    )


def request(page, action, **fields):
    reply = page.evaluate("message => chrome.runtime.sendMessage(message)", {"action": action, **fields})
    if not reply or reply.get("success") is not True:
        raise RunError((reply or {}).get("error", f"extension did not respond to {action}"))
    return reply


def save_receiver(page, url, token):
    errors = page.evaluate(
        """async receiver => {
          const errors = PageImageSaverHelpers.validateReceiverSettings(receiver);
          if (Object.keys(errors).length) return errors;
          const {imageUploaderSettings} = await chrome.storage.sync.get('imageUploaderSettings');
          await chrome.storage.sync.set({imageUploaderSettings: {...imageUploaderSettings, receiver}});
          return {};
        }""",
        {"enabled": True, "url": url.strip(), "token": token},
    )
    if errors:
        raise RunError(" ".join(errors.values()))


def monitor(page, reply, progress):
    while True:
        run = reply.get("run")
        if run is None:
            raise RunError("extension lost the active take-over run")
        summary = reply["summary"]
        state = run["status"]
        discovery = run["mode"] == "discovery"
        details = {"phase": run["mode"], "extension_status": state, "counts": summary}
        if state == "running":
            if discovery:
                done = summary["listingPagesVisited"]
                total = done + len(run["listings"]["queue"]) + len(run["listings"].get("pendingSeeds", []))
            else:
                total = summary["productsFound"]
                done = total - summary["pending"]
            progress.write(f"RUNNING: {done}/{total}", **details)
        elif state == "complete":
            if discovery:
                done = summary["listingPagesVisited"]
                progress.write(f"RUNNING: {done}/{done}", **details)
                return 0
            counts = ", ".join(f'{summary[key]} {label}' for key, label in (
                ("productsCaptured", "captured"), ("skipped", "verified skips"),
                ("gone", "gone"), ("excluded", "excluded"), ("failed", "failed"),
            ))
            progress.write(f"DONE: {counts}", **details)
            return 0
        else:
            reason = run.get("reason") or f"extension status {state}"
            paused = state == "paused"
            failures = [{key: row[key] for key in ("url", "reason", "diagnostic") if row.get(key)}
                        for row in run["products"] if row["status"] == "failed"]
            if failures:
                if failures[-1].get("reason"):
                    details["last_product_error"] = failures[-1]["reason"]
                details["failed_products"] = failures
            progress.write(f'{"PAUSED" if paused else "ERROR"}: {reason}', reason=reason, **details)
            return 3 if paused else 1
        page.wait_for_timeout(1000)
        reply = request(page, "takeoverStatus")


def run_takeover(args, config, source, extension, profile, progress):
    with lock_profile(profile) as lock, sync_playwright() as playwright:
        try:
            context = launch_context(playwright.chromium, extension, profile)
        except PlaywrightError:
            raise RunError("could not launch headed Chromium. Check the Playwright Chromium install and DISPLAY or WAYLAND_DISPLAY.") from None
        try:
            worker = (context.service_workers[0] if context.service_workers else
                      context.wait_for_event("serviceworker", timeout=15000))
            page = context.new_page()
            page.goto(worker.url.rsplit("/", 1)[0] + "/settings.html")
            current = request(page, "takeoverStatus")["run"]
            if current and current["status"] == "paused":
                progress.write(f'PAUSED: {current.get("reason") or "existing paused run"}',
                               phase=current["mode"], extension_status="paused")
                return 3
            if current and current["status"] == "running":
                raise RunError("profile already has a running take-over")
            save_receiver(page, args.receiver_url, progress.token)
            options = {"config": config}
            if args.max_products is not None:
                options["maxProducts"] = args.max_products
            preview = request(page, "takeoverImportDiscovery", sources=[source], **options)["run"]
            set_profile_state(lock, "active")
            exit_code = monitor(page, request(page, "takeoverStart", mode=preview["mode"],
                                              domain=config["domain"]), progress)
            if args.listing_seeds and exit_code == 0:
                preview = request(page, "takeoverImportDiscovery", reuse=True, **options)["run"]
                exit_code = monitor(page, request(page, "takeoverStart", mode=preview["mode"],
                                                  domain=config["domain"]), progress)
            set_profile_state(lock, "idle")
            return exit_code
        finally:
            context.close()


def main(argv=None):
    args = parse_args(argv)
    status = args.status_file.expanduser().resolve()
    log = args.log_file.expanduser().resolve()
    profile = args.profile.expanduser().resolve()
    inputs = [path.expanduser().resolve() for path in (args.queue, args.listing_seeds, args.token_file) if path]
    if status == log or any(path in inputs or path.is_relative_to(profile) for path in (status, log)):
        print("ERROR: choose distinct status and log paths outside the profile and input files", file=sys.stderr)
        return 1
    progress = Progress(status, log)
    try:
        for output in (status, log):
            output.parent.mkdir(parents=True, exist_ok=True)
        if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
            raise RunError("no display. Run from a graphical Linux session or WSLg with DISPLAY or WAYLAND_DISPLAY.")
        extension = args.extension.expanduser().resolve()
        if not (extension / "manifest.json").is_file():
            raise RunError("extension directory does not contain manifest.json")
        if args.token_file:
            progress.token = args.token_file.expanduser().read_text(encoding="utf-8").rstrip("\r\n")
        else:
            progress.token = os.environ.get(args.token_env, "")
        if not progress.token:
            raise RunError("receiver token file or environment variable is empty")
        config, source = read_source(args, extension)
        progress.write("RUNNING: 0/0", phase="setup")
        return run_takeover(args, config, source, extension, profile, progress)
    except (RunError, OSError, ValueError, PlaywrightError, KeyboardInterrupt) as error:
        if isinstance(error, PlaywrightError):
            reason = "Chromium or the extension stopped responding"
        elif isinstance(error, KeyboardInterrupt):
            reason = "interrupted by operator"
        else:
            reason = str(error)
        if progress.token:
            reason = reason.replace(progress.token, "[redacted]")
        try:
            progress.write(f"ERROR: {reason}", reason=reason)
        except OSError:
            pass
        print("ERROR: " + " ".join(reason.splitlines()), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
