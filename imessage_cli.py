#!/usr/bin/env python3
"""CLI helpers for sending Messages/iMessage texts from macOS."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path


LEGACY_BUDDY_SCRIPT = """
on run argv
    set targetHandle to item 1 of argv
    set targetMessage to item 2 of argv
    tell application "Messages"
        set targetService to 1st service whose service type = iMessage
        set targetBuddy to buddy targetHandle of targetService
        send targetMessage to targetBuddy
    end tell
    return "sent"
end run
""".strip()

UI_SEND_SCRIPT = """
on run argv
    set targetHandle to item 1 of argv
    set targetMessage to item 2 of argv
    set composeDelay to (item 3 of argv) as real
    set sendDelay to (item 4 of argv) as real

    tell application "Messages" to activate
    delay composeDelay

    set savedClipboard to ""
    try
        set savedClipboard to the clipboard as text
    end try

    try
        tell application "System Events"
            tell process "Messages"
                set frontmost to true
            end tell

            keystroke "n" using command down
            delay composeDelay

            set the clipboard to targetHandle
            keystroke "v" using command down
            delay 0.3
            key code 36
            delay composeDelay

            key code 48
            delay 0.2

            set the clipboard to targetMessage
            keystroke "v" using command down
            delay sendDelay
            key code 36
        end tell
    on error errMsg number errNum
        set the clipboard to savedClipboard
        error errMsg number errNum
    end try

    set the clipboard to savedClipboard
    return "submitted"
end run
""".strip()

class IMessageCliError(RuntimeError):
    """Raised when the CLI cannot complete a Messages operation."""


def normalize_handle(handle: str) -> str:
    value = handle.strip()
    if "@" in value:
        return value

    has_plus = value.startswith("+")
    digits = re.sub(r"\D", "", value)
    if not digits:
        raise IMessageCliError(f"Recipient handle is empty or invalid: {handle!r}")
    if has_plus:
        return f"+{digits}"
    if len(digits) == 10:
        return f"+1{digits}"
    if len(digits) == 11 and digits.startswith("1"):
        return f"+{digits}"
    return digits


def read_message(args: argparse.Namespace) -> str:
    if args.message and args.message_file:
        raise IMessageCliError("Use either --message or --message-file, not both.")
    if args.message_file:
        return Path(args.message_file).read_text(encoding="utf-8").strip()
    if args.message:
        return args.message.strip()
    raise IMessageCliError("Provide a message with --message or --message-file.")


def read_messages(args: argparse.Namespace) -> list[str]:
    if getattr(args, "messages_json", None):
        if args.message or args.message_file:
            raise IMessageCliError("Use either --messages-json or the single-message flags, not both.")
        try:
            parsed = json.loads(args.messages_json)
        except json.JSONDecodeError as exc:
            raise IMessageCliError(f"--messages-json must be valid JSON: {exc}") from exc

        if not isinstance(parsed, list):
            raise IMessageCliError("--messages-json must decode to a JSON array of strings.")

        messages = []
        for item in parsed:
            if not isinstance(item, str):
                raise IMessageCliError("--messages-json must contain only strings.")
            text = item.strip()
            if not text:
                raise IMessageCliError("--messages-json cannot contain empty messages.")
            messages.append(text)

        if not messages:
            raise IMessageCliError("--messages-json cannot be an empty list.")
        return messages

    message = read_message(args)
    if not message:
        raise IMessageCliError("Message text is empty.")
    return [message]


def run_osascript(script: str, script_args: list[str]) -> subprocess.CompletedProcess[str]:
    command = ["/usr/bin/osascript"]
    for line in script.splitlines():
        command.extend(["-e", line])
    command.extend(script_args)
    return subprocess.run(command, capture_output=True, text=True)


def ensure_messages_open(background: bool = True) -> None:
    open_target = "/System/Applications/Messages.app"
    command = ["/usr/bin/open"]
    if background:
        command.append("-g")
    command.extend(["-a", open_target])
    subprocess.run(command, capture_output=True, text=True, check=False)


def send_imessage(recipient: str, message: str, wait_seconds: float) -> str:
    ensure_messages_open()
    if wait_seconds > 0:
        time.sleep(wait_seconds)

    attempts = [("legacy buddy", LEGACY_BUDDY_SCRIPT)]
    errors: list[str] = []

    for label, script in attempts:
        result = run_osascript(script, [recipient, message])
        if result.returncode == 0:
            return label
        combined = "\n".join(part for part in [result.stdout.strip(), result.stderr.strip()] if part).strip()
        errors.append(f"{label}: {combined or 'unknown osascript failure'}")

    joined_errors = "\n\n".join(errors)
    raise IMessageCliError(
        "Unable to send via Messages.\n"
        "Make sure Messages is signed in, macOS Automation permissions are granted, "
        "and the recipient can be messaged from this Mac.\n\n"
        f"{joined_errors}"
    )


def send_via_ui(recipient: str, message: str, wait_seconds: float, send_delay: float) -> str:
    ensure_messages_open(background=False)
    compose_delay = max(wait_seconds, 0.8)
    final_send_delay = max(send_delay, 0.2)
    result = run_osascript(UI_SEND_SCRIPT, [recipient, message, str(compose_delay), str(final_send_delay)])
    if result.returncode == 0:
        # Give Messages a brief moment to commit the send before the next action.
        time.sleep(0.6)
        return "ui"

    combined = "\n".join(part for part in [result.stdout.strip(), result.stderr.strip()] if part).strip()
    raise IMessageCliError(
        "Unable to send via Messages UI automation.\n"
        "Grant Accessibility access to your terminal in System Settings > Privacy & Security > Accessibility.\n\n"
        f"{combined or 'unknown osascript failure'}"
    )


def send_multiple_messages(
    sender: callable,
    recipient: str,
    messages: list[str],
    *,
    between_seconds: float,
    **kwargs: object,
) -> str:
    strategy = ""
    for index, message in enumerate(messages):
        strategy = sender(recipient, message, **kwargs)
        if index < len(messages) - 1 and between_seconds > 0:
            time.sleep(between_seconds)
    return strategy


def doctor() -> int:
    print(f"python: {sys.version.split()[0]}")
    for binary in ["/usr/bin/osascript", "/usr/bin/open"]:
        print(f"{binary}: {'ok' if Path(binary).exists() else 'missing'}")

    warmup = subprocess.run(
        ["/usr/bin/osascript", "-e", 'return "ok"'],
        capture_output=True,
        text=True,
        check=False,
    )
    print(f"osascript round-trip: {'ok' if warmup.returncode == 0 else 'failed'}")
    accessibility = subprocess.run(
        ["/usr/bin/osascript", "-e", 'tell application "System Events" to return UI elements enabled'],
        capture_output=True,
        text=True,
        check=False,
    )
    accessibility_status = accessibility.stdout.strip() if accessibility.returncode == 0 else "unavailable"
    print(f"system events ui scripting: {accessibility_status}")

    ensure_messages_open()
    print("messages app: open requested")
    print("next step: try a dry-run `send` or `send-ui`, then a real send")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Send iMessages from macOS through the Messages app."
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    send_parser = subparsers.add_parser("send", help="Send a text message")
    send_parser.add_argument("recipient", help="Phone number or email registered with iMessage")
    send_parser.add_argument("--message", help="Message body")
    send_parser.add_argument("--message-file", help="Read the message body from a file")
    send_parser.add_argument(
        "--messages-json",
        help='JSON array of message strings to send as separate texts, for example: \'["one","two"]\'',
    )
    send_parser.add_argument(
        "--wait-seconds",
        type=float,
        default=1.0,
        help="Seconds to wait after opening Messages before sending (default: 1.0)",
    )
    send_parser.add_argument(
        "--between-seconds",
        type=float,
        default=0.8,
        help="Seconds to wait between multiple messages (default: 0.8)",
    )
    send_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate inputs and print what would be sent without sending anything",
    )
    send_parser.add_argument(
        "--service",
        choices=["imessage"],
        default="imessage",
        help="Send through the Messages iMessage service.",
    )

    send_ui_parser = subparsers.add_parser("send-ui", help="Send through Messages UI automation")
    send_ui_parser.add_argument("recipient", help="Phone number or email to place in the Messages compose field")
    send_ui_parser.add_argument("--message", help="Message body")
    send_ui_parser.add_argument("--message-file", help="Read the message body from a file")
    send_ui_parser.add_argument(
        "--messages-json",
        help='JSON array of message strings to send as separate texts, for example: \'["one","two"]\'',
    )
    send_ui_parser.add_argument(
        "--wait-seconds",
        type=float,
        default=1.0,
        help="Seconds to wait while Messages opens the compose UI (default: 1.0)",
    )
    send_ui_parser.add_argument(
        "--between-seconds",
        type=float,
        default=1.8,
        help="Seconds to wait between multiple UI-sent messages (default: 1.8)",
    )
    send_ui_parser.add_argument(
        "--send-delay",
        type=float,
        default=0.5,
        help="Seconds to wait after pasting the message before pressing Return (default: 0.5)",
    )
    send_ui_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate inputs and print what would be sent without sending anything",
    )

    subparsers.add_parser("doctor", help="Check local prerequisites")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        if args.command == "doctor":
            return doctor()

        if args.command == "send":
            recipient = normalize_handle(args.recipient)
            messages = read_messages(args)

            if args.dry_run:
                print(f"dry-run recipient: {recipient}")
                for index, message in enumerate(messages, start=1):
                    print(f"dry-run message {index}: {message}")
                return 0

            strategy = send_multiple_messages(
                send_imessage,
                recipient,
                messages,
                between_seconds=max(args.between_seconds, 0.0),
                wait_seconds=args.wait_seconds,
            )
            print(f"submitted via {strategy} AppleScript path to {recipient}")
            print(f"message count: {len(messages)}")
            print("note: this path is iMessage-only and will fail if the recipient is not registered with iMessage.")
            return 0

        if args.command == "send-ui":
            recipient = normalize_handle(args.recipient)
            messages = read_messages(args)

            if args.dry_run:
                print(f"dry-run recipient: {recipient}")
                for index, message in enumerate(messages, start=1):
                    print(f"dry-run message {index}: {message}")
                return 0

            strategy = send_multiple_messages(
                send_via_ui,
                recipient,
                messages,
                between_seconds=max(args.between_seconds, 0.0),
                wait_seconds=args.wait_seconds,
                send_delay=args.send_delay,
            )
            print(f"submitted via {strategy} automation path to {recipient}")
            print(f"message count: {len(messages)}")
            print("note: this path uses the Messages compose UI and can work for iMessage or SMS, depending on what Messages chooses.")
            return 0

        raise IMessageCliError(f"Unsupported command: {args.command}")
    except IMessageCliError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
