import json
import unittest
from unittest.mock import patch

from marketplace import (
    candidates, check_results, eligible, registry_issues, release_revision,
    source_history, source_url, still_current,
)


REPO = "Asherlc/paseo-plugins"
PATH = "plugins/example"
FIRST = "a" * 40
SECOND = "b" * 40
THIRD = "c" * 40


class CandidateTests(unittest.TestCase):
    @patch("marketplace.run")
    def test_recognizes_an_exact_submission_from_a_previous_account(self, run):
        run.return_value = json.dumps([[
            {"number": 1, "user": {"login": "previous"}, "body": f"### Source\n\n{source_url(REPO, PATH, FIRST)}"},
        ]])
        self.assertEqual(source_history(REPO, registry_issues()), {PATH: [FIRST]})
        self.assertFalse(any(arg.startswith("creator=") for arg in run.call_args.args))

    @patch("marketplace.run", return_value='[{"tagName": "v1.0"}]')
    @patch("marketplace.git")
    def test_skips_tags_without_a_completed_release(self, git, _run):
        git.side_effect = ["v2.0\nv1.0", FIRST]
        self.assertEqual(release_revision(REPO, SECOND), FIRST)
        git.assert_called_with("rev-parse", "refs/tags/v1.0^{commit}")

    def test_source_history_is_scoped_and_ordered(self):
        issues = [
            {"number": 1, "body": f"### Source\n\n{source_url(REPO, PATH, FIRST)}"},
            {"number": 3, "body": f"### Source\n\n{source_url('someone/else', PATH, THIRD)}"},
            {"number": 2, "body": f"### Source\n\n{source_url(REPO, PATH, SECOND)}"},
            {"number": 4, "body": f"### Source\n\n{source_url(REPO, 'plugins/other', THIRD)}"},
            {"number": 5, "body": f"### Notes\n\n{source_url(REPO, PATH, THIRD)}"},
        ]
        self.assertEqual(source_history(REPO, issues), {PATH: [SECOND, FIRST], "plugins/other": [THIRD]})

    @patch("marketplace.git")
    def test_new_and_duplicate_revisions_need_no_diff(self, git):
        self.assertTrue(eligible(PATH, FIRST, [], None))
        self.assertFalse(eligible(PATH, FIRST, [FIRST], None))
        git.assert_not_called()

    @patch("marketplace.git")
    def test_unrelated_change_skips_and_shared_change_or_revert_submits(self, git):
        git.return_value = ""
        self.assertFalse(eligible(PATH, THIRD, [SECOND, FIRST], None))
        git.assert_called_once_with("diff", "--name-only", SECOND, THIRD, "--", PATH, "shared")
        git.return_value = "shared/example.ts"
        self.assertTrue(eligible(PATH, THIRD, [SECOND, FIRST], None))

    @patch("marketplace.git")
    def test_approved_pin_prevents_a_duplicate_backfill(self, git):
        git.return_value = ""
        self.assertFalse(eligible(PATH, THIRD, [], FIRST))
        git.assert_called_once_with("diff", "--name-only", FIRST, THIRD, "--", PATH, "shared")

    @patch("marketplace.approved_revision", return_value=None)
    @patch("marketplace.registry_issues", return_value=[])
    @patch("marketplace.release_revision", return_value=SECOND)
    @patch("marketplace.git")
    def test_release_trigger_recovers_full_backfill_if_it_replaces_a_pending_run(self, git, _release, _issues, _pin):
        git.side_effect = [
            THIRD,
            "plugins/cheapskate/paseo-plugin.json\nplugins/example/paseo-plugin.json",
            '{"id": "cheapskate"}', '{"id": "example"}',
        ]
        self.assertEqual(
            [(item["path"], item["revision"]) for item in candidates(REPO, FIRST)],
            [("plugins/cheapskate", SECOND), (PATH, THIRD)],
        )

    @patch("marketplace.approved_revision", side_effect=RuntimeError("Registry unavailable"))
    @patch("marketplace.registry_issues", return_value=[])
    @patch("marketplace.release_revision", return_value=None)
    @patch("marketplace.git", side_effect=[FIRST, f"{PATH}/paseo-plugin.json", '{"id": "example"}'])
    def test_planning_fails_if_a_registry_pin_cannot_be_verified(self, _git, _release, _issues, _pin):
        with self.assertRaisesRegex(RuntimeError, "Registry unavailable"):
            candidates(REPO)

    def test_only_successful_candidate_jobs_supply_their_plan_entries(self):
        planned = [{"path": PATH, "revision": FIRST}, {"path": "plugins/failed", "revision": FIRST}]
        jobs = [
            {"name": f"marketplace / Check {PATH} @ {FIRST}", "conclusion": "success"},
            {"name": f"Check plugins/failed @ {FIRST}", "conclusion": "failure"},
            {"name": f"Check plugins/failed @ {SECOND}", "conclusion": "success"},
            {"name": f"Check plugins/unplanned @ {FIRST}", "conclusion": "success"},
        ]
        self.assertEqual(check_results(planned, jobs), [planned[0]])

    @patch("marketplace.git")
    def test_submission_ignores_a_stale_check_when_current_contents_differ(self, git):
        git.return_value = "plugins/example/index.client.tsx"
        self.assertFalse(still_current(PATH, FIRST, SECOND))
        git.return_value = ""
        self.assertTrue(still_current(PATH, FIRST, SECOND))


if __name__ == "__main__":
    unittest.main()
