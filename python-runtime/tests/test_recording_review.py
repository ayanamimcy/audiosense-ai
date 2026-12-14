import json
import unittest
from unittest.mock import Mock

from local_audio_runtime.recording_review import apply_edits, batches, context, review_batch, valid_edit


class RecordingReviewTest(unittest.TestCase):
    def test_windows_cover_full_recording_with_context(self):
        lines = [str(i) for i in range(20)] + ['x' * 701]
        self.assertEqual(list(batches(lines)), [(0, 8), (8, 16), (16, 20), (20, 21)])
        window = json.loads(context(lines, 8, 16))
        self.assertTrue(window['before'].endswith('7'))
        self.assertEqual(window['target'][0]['id'], 8)
        self.assertTrue(window['after'].startswith('16'))

    def test_translation_uses_corrected_source(self):
        model = Mock()
        model.generate.side_effect = [
            '[{"id":0,"old":"本番感狂","new":"本番環境"}]',
            '[{"id":0,"translation":"不要部署到生产环境。"}]',
        ]
        rows = review_batch(model, ['本番感狂へのデプロイは行わないでください。'], 0, 1)
        self.assertIn('本番環境', model.generate.call_args.args[0])
        self.assertTrue(rows[0]['text'].startswith('本番環境'))
        self.assertIn('生产环境', rows[0]['translation'])

    def test_reject_unsafe_edits(self):
        self.assertFalse(valid_edit('午後3時に開始', '午後4時に開始'))
        self.assertFalse(valid_edit('Do not ship today', 'Do ship today'))
        self.assertFalse(valid_edit('本日は発送しません', '本日は発送します'))
        lines = ['abc abc', 'abc def']
        apply_edits('[{"id":0,"old":"abc","new":"abd"},{"id":1,"old":"abc","new":"abd"}]', lines, 0, 1)
        self.assertEqual(lines, ['abc abc', 'abc def'])

    def test_misaligned_output_never_attaches(self):
        model = Mock()
        model.generate.side_effect = ['bad', 'bad', '[{"id":1,"translation":"乙"},{"id":0,"translation":"甲"}]', '', '']
        rows = review_batch(model, ['A', 'B'], 0, 2)
        self.assertEqual([r['translation'] for r in rows], [None, None])

    def test_auto_to_english_only_translates_japanese(self):
        model = Mock()
        model.generate.return_value = '[{"id":1,"translation":"Hello"}]'
        rows = review_batch(model, ["Good morning", "こんにちは"], 0, 2, "en", ["en", "ja"], False)
        model.generate.assert_called_once()
        prompt = model.generate.call_args.args[0]
        self.assertIn("英语", prompt)
        self.assertNotIn("Good morning", prompt)
        self.assertEqual([r["translation"] for r in rows], [None, "Hello"])
        self.assertTrue(all(r["ok"] for r in rows))

    def test_off_keeps_proofreading(self):
        model = Mock()
        model.generate.return_value = '[{"id":0,"old":"本番感狂","new":"本番環境"}]'
        rows = review_batch(model, ["本番感狂へのデプロイを確認"], 0, 1, "off")
        model.generate.assert_called_once()
        self.assertIn("本番環境", rows[0]["text"])
        self.assertIsNone(rows[0]["translation"])

    def test_paragraph_suggestions_restricted_to_eligible_ids(self):
        model = Mock()
        model.generate.side_effect = ['[]', '[0, 1, 2, 3, true]']
        rows = review_batch(model, ["A", "B", "C"], 0, 3, "off", join_candidates={2})
        self.assertEqual([row["join"] for row in rows], [False, False, True])

    def test_copy_retry_and_protected_names(self):
        model = Mock()
        model.generate.side_effect = ['[{"id":0,"old":"とう","new":"大坪"}]',
                                      '[{"id":0,"translation":"とうさんお願いします"}]', '请您来。']
        row = review_batch(model, ['とうさんお願いします'], 0, 1)[0]
        self.assertEqual(row['text'], 'とうさんお願いします')
        self.assertEqual(row['translation'], '请您来。')
