import { extractSection, getRobloxDoc, listSections, isDocCategory, docUrl } from '../roblox-docs.js';

const SAMPLE = [
  '# Class: ProximityPrompt',
  '',
  '> Summary line.',
  '',
  '## Description',
  '',
  'The **ProximityPrompt** instance lets you prompt players.',
  '',
  '## Properties',
  '',
  '### ActionText',
  '',
  'Action shown to the player.',
  '',
  '## Events',
  '',
  'Triggered when things happen.',
].join('\n');

describe('roblox-docs markdown helpers', () => {
  test('listSections returns ##-level headings only', () => {
    expect(listSections(SAMPLE)).toEqual(['Description', 'Properties', 'Events']);
  });

  test('extractSection returns one section up to the next heading', () => {
    const section = extractSection(SAMPLE, 'Description');
    expect(section).toContain('## Description');
    expect(section).toContain('lets you prompt players');
    expect(section).not.toContain('## Properties');
  });

  test('extractSection keeps ###-level subsections inside their parent', () => {
    const section = extractSection(SAMPLE, 'properties');
    expect(section).toContain('### ActionText');
    expect(section).not.toContain('## Events');
  });

  test('extractSection returns undefined for a missing section', () => {
    expect(extractSection(SAMPLE, 'Methods')).toBeUndefined();
  });

  test('isDocCategory accepts known categories and rejects others', () => {
    expect(isDocCategory('classes')).toBe(true);
    expect(isDocCategory('enums')).toBe(true);
    expect(isDocCategory('bogus')).toBe(false);
  });

  test('docUrl builds the create.roblox.com markdown URL', () => {
    expect(docUrl('classes', 'ProximityPrompt'))
      .toBe('https://create.roblox.com/docs/reference/engine/classes/ProximityPrompt.md');
  });

  test('simultaneous section requests share one page but keep separate results', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(SAMPLE));
    try {
      const [description, properties] = await Promise.all([
        getRobloxDoc('classes', 'PromptFixture', 'Description'),
        getRobloxDoc('classes', 'PromptFixture', 'Properties'),
      ]);
      expect(description.content).toContain('prompt players');
      expect(properties.content).toContain('ActionText');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test('concurrent failures are shared and the next call can retry', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const load = () => getRobloxDoc('classes', 'RetryFixture');
    try {
      const results = await Promise.allSettled(Array.from({ length: 32 }, load));
      expect(results.every(r => r.status === 'rejected')).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fetchMock.mockResolvedValueOnce(new Response(SAMPLE));
      await expect(load()).resolves.toMatchObject({ content: SAMPLE });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      fetchMock.mockRestore();
    }
  });

  test('an unresolved lookup returns ranked recommendations from the official engine index', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ status: 404, ok: false } as Response)
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        text: async () => [
          'reference/engine/classes/Camera',
          'reference/engine/classes/ProximityPrompt',
          'reference/engine/datatypes/CFrame',
          'reference/engine/enums/KeyCode',
        ].join('\n'),
      } as Response);

    try {
      const [result, other] = await Promise.all([
        getRobloxDoc('classes', 'ProximtyPrompt'),
        getRobloxDoc('classes', 'ProximtyPrompt'),
      ]);
      expect(other).toEqual(result);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      expect(result.recommendations?.[0]).toMatchObject({
        category: 'classes',
        name: 'ProximityPrompt',
      });
      expect(result.content).toContain('No exact Roblox documentation page found');
      expect(result.content).toContain('classes/ProximityPrompt');
      expect(result.content).toContain('datatypes/CFrame');
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('section boundaries in code examples', () => {
  test('ignores headings inside fenced examples with CRLF and preserves exact content', () => {
    const example = ['## Usage', '````luau', '## Fake heading', '```', '# Still code', '````',
      '~~~text', '## Another', '~~~', 'Done.'].join('\r\n');
    const doc = example + '\r\n# Other\r\n## Usage\r\nRepeated section\r\n## Events\r\n';
    expect(listSections(doc)).toEqual(['Usage', 'Usage', 'Events']);
    expect(extractSection(doc, 'usage')).toBe(example);
    expect(extractSection(doc, 'Another')).toBeUndefined();
  });

  test('callers cannot mutate another result through the cached index', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(SAMPLE));
    try {
      const first = await getRobloxDoc('classes', 'MutableSectionFixture');
      first.sections.length = 0;
      const second = await getRobloxDoc('classes', 'MutableSectionFixture', 'events');
      expect(second.sections).toEqual(['Description', 'Properties', 'Events']);
      expect(second.content).toContain('Triggered when');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      fetchMock.mockRestore();
    }
  });
});
