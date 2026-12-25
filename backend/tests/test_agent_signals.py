"""동기 라우트 스레드에서 메인 asyncio 루프로 전달되는 에이전트 신호 회귀."""

import asyncio
import unittest
from unittest.mock import patch

from app.services.agent_signals import AgentSignals


class AgentSignalsThreadSafetyTests(unittest.IsolatedAsyncioTestCase):
    async def test_hf_hold_visible_and_cleared(self):
        signals = AgentSignals()
        loop = asyncio.get_running_loop()
        signals.bind_loop(loop)
        email = "artist@example.com"
        with patch("app.services.agent_signals.time.monotonic", return_value=100):
            signals.touch(email)
            signals.set_hf_hold(email, "unknown")
            self.assertEqual(signals.hf_hold(email.upper()), "unknown")
            self.assertIsNone(signals.hf_hold("other@example.com"))
        with patch("app.services.agent_signals.time.monotonic", return_value=150):
            signals.touch(email)
            self.assertIsNone(signals.hf_hold(email))
            signals.set_hf_hold(email, "mismatch")
            signals.unbind_loop(loop)
            signals.touch(email)
            self.assertIsNone(signals.hf_hold(email))

    async def test_worker_thread_signal_and_touch_run_on_bound_loop(self):
        signals = AgentSignals()
        loop = asyncio.get_running_loop()
        signals.bind_loop(loop)

        await asyncio.to_thread(signals.touch, "Artist@Example.com")
        await asyncio.sleep(0)
        self.assertTrue(signals.connected("artist@example.com"))

        await asyncio.to_thread(signals.signal, "Artist@Example.com", "sync")
        self.assertEqual(
            await signals.wait("artist@example.com", timeout=0.2),
            "sync",
        )
        signals.unbind_loop(loop)


if __name__ == "__main__":
    unittest.main()
