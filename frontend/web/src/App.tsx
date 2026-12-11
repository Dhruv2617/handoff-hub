import { MotionConfig } from 'motion/react';
import Dashboard from './pages/Dashboard';
import Room from './pages/Room';

export default function App() {
  const m = /^\/room\/([A-Za-z0-9_-]{1,64})\/?$/.exec(location.pathname);
  return (
    <MotionConfig reducedMotion="user">{m ? <Room roomId={m[1]!} /> : <Dashboard />}</MotionConfig>
  );
}
