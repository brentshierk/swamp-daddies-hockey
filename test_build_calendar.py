#!/usr/bin/env python3
"""Self-check for the calendar builder. Run: python3 test_build_calendar.py"""
import re

from build_calendar import (ADULT, NOISE, YOUTH, drop_goalie_twins, esc, fold,
                            still_relevant, strip_html)


def test_fold_roundtrips():
    long_line = "DESCRIPTION:" + "a bunch of registration detail " * 12
    folded = fold(long_line)
    assert all(len(l.encode()) <= 75 for l in folded.split("\r\n")), folded
    assert re.sub(r"\r\n ", "", folded) == long_line
    assert fold("SUMMARY:short") == "SUMMARY:short"          # untouched
    assert re.sub(r"\r\n ", "", fold("SUMMARY:Stick & Pück " * 20)).startswith("SUMMARY:Stick")


def test_esc():
    assert esc("Open Hockey, 18+; $20") == r"Open Hockey\, 18+\; $20"
    assert esc("line1\nline2") == r"line1\nline2"


def test_still_relevant():
    cutoff = "20260820"
    # A weekly series that already ended is dropped...
    assert not still_relevant("\nDTSTART:20260601T200000\nRRULE:FREQ=WEEKLY;UNTIL=20260712T035959Z", cutoff)
    # ...but one still running is kept, even though DTSTART is in the past.
    assert still_relevant("\nDTSTART:20260601T200000\nRRULE:FREQ=WEEKLY;UNTIL=20261212T035959Z", cutoff)
    # Open-ended and COUNT-bounded series are kept; the client expands them.
    assert still_relevant("\nDTSTART:20260101T200000\nRRULE:FREQ=WEEKLY;BYDAY=TU", cutoff)
    assert still_relevant("\nDTSTART:20260101T200000\nRRULE:FREQ=WEEKLY;COUNT=99", cutoff)
    # One-off events fall back to their own dates.
    assert not still_relevant("\nDTSTART:20260810T200000\nDTEND:20260810T213000", cutoff)
    assert still_relevant("\nDTSTART:20260828T200000\nDTEND:20260828T213000", cutoff)


def test_session_classification():
    keep = ["Adult Pick-Up Hockey", "Stick & Puck", "Stick and Puck", "Pick- up Hockey",
            "Adult Open", "Father & Son", "Adult Clinic Players- wk 2",
            "Class: OVER 50 LEAGUE: JULY - DEC 2026", "Drop-In Hockey 18+"]
    drop = ["Panthers Development Academy: 2 TIMES PER WEEK", "10U PDL - QTR 1",
            "JK Private (High Level)", "Hockey Academy - Aug 29th - Oct 24th",
            "PDL Elite Skills Clinic - 10U/13U",       # "clinic" but youth wins
            "Class: HA - Sundays at 8:00am", "Winter Camp - Dec 21", "Learn to Play"]
    for t in keep:
        assert ADULT.search(t) and not YOUTH.search(t) and not NOISE.search(t), f"should keep: {t}"
    for t in drop:
        assert not (ADULT.search(t) and not YOUTH.search(t)), f"should drop: {t}"
    for t in ["Private Lessons", "Time Change", "Open Freestyle", "PUBLIC SKATING"]:
        assert NOISE.search(t), f"should be noise: {t}"
    # A scratched session must survive -- that is the point of checking the calendar.
    assert not NOISE.search("CANCELLED")


def test_drop_goalie_twins():
    def ev(summary, start):
        return f"SUMMARY:{summary}\r\nDTSTART:{start}\r\nDTEND:{start}"
    same_slot = [ev("[Rink A] Adult Pick-Up Hockey", "20260829T214500Z"),
                 ev("[Rink A] Adult Pick-Up Goalies", "20260829T214500Z")]
    assert len(drop_goalie_twins(same_slot)) == 1
    assert "Goalies" not in drop_goalie_twins(same_slot)[0]

    # A goalie-only session with no skater twin is real ice time -- keep it.
    lonely = [ev("[Rink A] Goalie Clinic", "20260901T000000Z"),
              ev("[Rink B] Adult Open", "20260901T000000Z")]
    assert len(drop_goalie_twins(lonely)) == 2
    # Different rink at the same minute must not cannibalise each other.
    cross = [ev("[Rink A] Adult Pick-Up Hockey", "20260901T000000Z"),
             ev("[Rink B] Adult Pick-Up Goalies", "20260901T000000Z")]
    assert len(drop_goalie_twins(cross)) == 2


def test_strip_html():
    got = strip_html("Full gear required!<br /><ul><li>Skates</li><li>Helmet</li></ul>&nbsp;")
    assert "<" not in got and "&nbsp;" not in got
    assert "- Skates" in got and "- Helmet" in got


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"ok  {name}")
    print("all checks passed")
