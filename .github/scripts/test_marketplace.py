import unittest
from unittest.mock import patch

from marketplace import candidates, check_results, eligible, source_history, source_url, still_current


REPO = "Asherlc/paseo-plugins"
PATH = "plugins/example"
FIRST = "a" * 40
SECOND = "b" * 40
THIRD = "c" * 40


class CandidateTests(unittest.TestCase):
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

    def test_only_successful_candidate_jobs_supply_their_plan_entries(self):
        planned = [{"path": PATH}, {"path": "plugins/failed"}]
        jobs = [
            {"name": f"marketplace / Check {PATH}", "conclusion": "success"},
            {"name": "Check plugins/failed", "conclusion": "failure"},
            {"name": "Check plugins/unplanned", "conclusion": "success"},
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
