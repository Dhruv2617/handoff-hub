import { describe, expect, test } from 'vitest';
import { connectedBanner, disconnectedBanner, nameList } from '../src/format.js';

describe('connectedBanner', () => {
  test('two members: names, handshake, (you) under own figure', () => {
    const b = connectedBanner('Brave Otter', ['Plucky Gecko']);
    expect(b).toContain('We are connected now! Brave Otter and Plucky Gecko.');
    expect(b).toContain('/|\\___');
    const lines = b.split('\n');
    const nameLine = lines.find((l) => l.includes('Brave Otter') && l.includes('Plucky Gecko') && !l.includes('***'))!;
    const youLine = lines.find((l) => l.includes('(you)'))!;
    expect(youLine.indexOf('(you)')).toBeLessThan(nameLine.indexOf('Plucky Gecko'));
  });

  test('announces who joined and counts a bigger room', () => {
    const b = connectedBanner('A', ['B', 'C'], 'C');
    expect(b.split('\n')[0]).toBe('C joined the room.');
    expect(b).toContain('3 of us in this room');
    expect(b.match(/O/g)!.length).toBe(3);
  });

  test('caps the figures and sanitizes names', () => {
    const b = connectedBanner('Me', ['a', 'b', 'c', 'd', 'e', 'f', 'g<script>']);
    expect(b).toContain('...and 2 more');
    expect(b).not.toContain('<');
  });
});

describe('disconnectedBanner', () => {
  test('hands apart, title, (you) first', () => {
    const b = disconnectedBanner('Jolly Wombat', ['Nimble Raven'], 'Disconnected. The room is closed.');
    expect(b).toContain('*** Disconnected. The room is closed. ***');
    expect(b).toContain('//');
    expect(b).not.toMatch(/\/\|\\_+\/\|\\/);
    expect(b).toContain('(you)');
  });
  test('nameList reads naturally', () => {
    expect(nameList(['A'])).toBe('A');
    expect(nameList(['A', 'B'])).toBe('A and B');
    expect(nameList(['A', 'B', 'C'])).toBe('A, B and C');
  });
});
