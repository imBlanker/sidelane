"""Run with python -B test/unit/test_atspi_editor.py; no live desktop required."""
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'native/linux'))
with patch.dict(sys.modules, {'gi': MagicMock(), 'gi.repository': MagicMock()}):
    import sidelane_atspi as host

R, S = host.R, host.S
host.Atspi.Text.get_character_count.side_effect = len
host.Atspi.Text.get_text.side_effect = lambda text, start, end: text[start:end]


def accessible(role, path, raw='', *children, states=(), name='', attrs=None):
    acc = MagicMock(path=path)
    acc.get_name.return_value = name
    acc.get_role.return_value = role
    acc.get_text_iface.return_value = raw
    acc.get_attributes.return_value = attrs or {}
    acc.get_process_id.return_value = 123
    acc.get_toolkit_name.return_value = 'Chromium'
    acc.get_child_count.return_value = len(children)
    acc.get_child_at_index.side_effect = children.__getitem__
    acc.states = {S.ENABLED, S.VISIBLE, S.SHOWING, *states}
    acc.get_state_set.return_value.contains.side_effect = acc.states.__contains__
    return acc


class EditorTest(unittest.TestCase):
    def setUp(self):
        self.leaf = accessible(R.STATIC, '/break', '\n', states=[S.EDITABLE],
                               attrs={'class': 'ProseMirror-trailingBreak'})
        paragraph = accessible(R.PARAGRAPH, '/p', '\n', self.leaf, states=[S.EDITABLE])
        self.editor = accessible(R.SECTION, '/editor', host.EMBEDDED, paragraph, name='群聊',
                                 states=[S.EDITABLE, S.FOCUSABLE, S.FOCUSED], attrs={'class': 'ProseMirror'})
        self.win = accessible(R.FRAME, '/win', '', self.editor, accessible(R.ENTRY, '/other', states=[S.EDITABLE]))

    def snapshot(self, registered=True):
        with patch.object(host, 'find_window', return_value=self.win), patch.object(host.xw, 'registered', return_value=registered):
            nodes = host.handle({'cmd': 'snapshot', 'windowId': 'win'})['nodes']
        return [n for n in nodes if n['role'] == 'textbox']

    def test_only_parent_and_unrelated_field_are_targets(self):
        editor, other = self.snapshot()
        self.assertEqual((editor['ref'], editor['objectId'], editor['name'], editor['value']), ('0', '/editor', '群聊', ''))
        self.assertTrue(editor['states']['internallyFocused'])
        self.assertEqual(other['ref'], '1')
        self.assertNotIn('internallyFocused', other['states'])
        self.assertIs(host.resolve(self.win, '0.0.0', None), self.leaf)
        with self.assertRaisesRegex(RuntimeError, 'STALE'):
            host.resolve(self.win, '0.0.0', editor)
        self.leaf.get_text_iface.return_value = '  draft  '
        self.editor.get_child_at_index(0).get_text_iface.return_value = host.EMBEDDED
        self.editor.get_text_iface.return_value = '  draft  '
        self.assertEqual(self.snapshot()[0]['value'], '  draft  ')
        self.assertEqual(host.editor_text(self.editor), '  draft  ')

    def test_scope_and_focus(self):
        self.assertEqual(len(self.snapshot(False)), 4)
        self.win.get_toolkit_name.return_value = 'gtk'
        self.assertEqual(len(self.snapshot()), 4)
        self.win.get_toolkit_name.return_value = 'Chromium'
        self.leaf.states.add(S.FOCUSABLE)
        self.assertEqual([n['ref'] for n in self.snapshot()], ['0', '0.0.0', '1'])
        for state in (S.FOCUSED, S.VISIBLE, S.FOCUSABLE, S.SHOWING, S.ENABLED):
            self.editor.states.remove(state)
            self.assertNotIn('internallyFocused', self.snapshot()[0]['states'])
            self.editor.states.add(state)
        self.editor.get_attributes.return_value = {'type': 'password'}
        self.assertNotIn('internallyFocused', self.snapshot()[0]['states'])
        self.editor.get_role.return_value = R.PASSWORD_TEXT
        self.assertTrue(self.snapshot()[0]['states']['protected'])
        with self.assertRaises(host.xw.Refused):
            host.editor_text(self.editor)


if __name__ == '__main__':
    unittest.main()
