import { describe, expect, it, jest } from '@jest/globals';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Json } from '@streamy/types';
import { afterEach } from '@jest/globals';
import { FakeClient } from '../src/api/fake.js';
import type { JsonSchema } from '../src/api/types.js';
import { FieldControl, ParamsForm } from '../src/components/forms.js';
import { fieldFor } from '../src/model/schema-form.js';
import { EditorProvider } from '../src/store/context.js';
import { createEditorStore } from '../src/store/store.js';

afterEach(cleanup);

function renderField(schema: JsonSchema, value: Json | undefined, required = false) {
  const client = new FakeClient();
  const store = createEditorStore(client);
  const onChange = jest.fn<(v: unknown) => void>();
  const utils = render(
    <EditorProvider store={store} client={client}>
      <FieldControl spec={fieldFor('field', schema, required)} value={value} onChange={onChange} />
    </EditorProvider>,
  );
  return { ...utils, onChange };
}

describe('generated fields render the right control', () => {
  it('string: text input, empty clears an optional value', () => {
    const { container, onChange } = renderField({ type: 'string' }, 'hi');
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    expect(input.value).toBe('hi');
    fireEvent.change(input, { target: { value: 'hey' } });
    expect(onChange).toHaveBeenLastCalledWith('hey');
    fireEvent.change(input, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('enum: select with the options', () => {
    const { container, onChange } = renderField({ type: 'string', enum: ['cpu', 'mem'] }, 'cpu');
    const select = container.querySelector('select') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['', 'cpu', 'mem']);
    fireEvent.change(select, { target: { value: 'mem' } });
    expect(onChange).toHaveBeenLastCalledWith('mem');
  });

  it('number: number input; integer rounds', () => {
    const { container, onChange } = renderField({ type: 'integer' }, 3);
    const input = container.querySelector('input[type="number"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '4.6' } });
    expect(onChange).toHaveBeenLastCalledWith(5);
  });

  it('bounded number: slider plus number', () => {
    const { container, onChange } = renderField({ type: 'number', minimum: 0, maximum: 100 }, 40);
    const range = container.querySelector('input[type="range"]') as HTMLInputElement;
    expect(range.value).toBe('40');
    fireEvent.change(range, { target: { value: '70' } });
    expect(onChange).toHaveBeenLastCalledWith(70);
  });

  it('boolean: switch', () => {
    renderField({ type: 'boolean' }, undefined);
    const sw = screen.getByRole('switch');
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });

  it('boolean switch toggles on', () => {
    const { onChange } = renderField({ type: 'boolean' }, false);
    fireEvent.click(screen.getByRole('switch'));
    expect(onChange).toHaveBeenLastCalledWith(true);
  });

  it('multiline: textarea; hotkey and template: mono input with a hint line', () => {
    const m = renderField({ type: 'string', 'x-streamy': 'multiline' }, 'a\nb');
    expect((m.container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('a\nb');
    m.unmount();
    const h = renderField({ type: 'string', 'x-streamy': 'hotkey' }, 'cmd+c');
    expect(h.container.querySelector('input.mono')).not.toBeNull();
    expect(h.container.textContent).toMatch(/cmd\+shift\+p/);
    h.unmount();
    const t = renderField({ type: 'string', 'x-streamy': 'template' }, '');
    expect(t.container.textContent).toMatch(/\{\{ expressions \}\}/);
  });

  it('app: a picker button, icon: an icon well', () => {
    const a = renderField({ type: 'string', 'x-streamy': 'app' }, '');
    expect(a.container.querySelector('.picker-btn')?.textContent).toMatch(/Choose an app/);
    a.unmount();
    const i = renderField({ type: 'string', 'x-streamy': 'icon' }, 'lucide:globe');
    expect(screen.getByLabelText('Choose icon')).toBeTruthy();
    expect(i.container.textContent).toContain('lucide:globe');
  });

  it('steps: ordered list with add, reorder and remove', () => {
    const steps: Json[] = [{ do: 'core.media', with: { control: 'next' } }, { delay: 400 }];
    const { onChange, container } = renderField(
      { type: 'array', 'x-streamy': 'steps', items: { type: 'object' } },
      steps,
    );
    expect(container.querySelectorAll('li.step')).toHaveLength(2);
    fireEvent.click(screen.getAllByLabelText('Move step down')[0]!);
    expect(onChange).toHaveBeenLastCalledWith([steps[1], steps[0]]);
    fireEvent.click(screen.getAllByLabelText('Remove step')[1]!);
    expect(onChange).toHaveBeenLastCalledWith([steps[0]]);
    fireEvent.click(screen.getByText('Delay'));
    expect(onChange).toHaveBeenLastCalledWith([...steps, { delay: 250 }]);
  });

  it('marks required fields and shows the description as help', () => {
    const { container } = renderField(
      { type: 'string', description: 'The page to open' },
      'x',
      true,
    );
    expect(container.querySelector('.req')).not.toBeNull();
    expect(container.textContent).toContain('The page to open');
  });

  it('unknown shapes and mismatched values get a JSON textarea', () => {
    const { container, onChange } = renderField({ type: 'string' }, ['cmd+a', 'cmd+c']);
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(JSON.parse(ta.value)).toEqual(['cmd+a', 'cmd+c']);
    fireEvent.change(ta, { target: { value: '["cmd+x"]' } });
    fireEvent.blur(ta);
    expect(onChange).toHaveBeenLastCalledWith(['cmd+x']);
  });
});

describe('ParamsForm', () => {
  it('renders one field per property and writes relative paths', async () => {
    const client = new FakeClient();
    const store = createEditorStore(client);
    await act(async () => {
      await store.getState().init();
    });
    const entry = store.getState().catalog!.plugins[0]!.actions.find((a) => a.id === 'core.shell')!;
    const onSet = jest.fn();
    const { container } = render(
      <EditorProvider store={store} client={client}>
        <ParamsForm entry={entry} value={{ run: 'ls' }} onSet={onSet} />
      </EditorProvider>,
    );
    expect(
      [...container.querySelectorAll('[data-field]')].map((e) => e.getAttribute('data-field')),
    ).toEqual(['run', 'timeoutSec', 'showOutput']);
    fireEvent.change(container.querySelector('textarea')!, { target: { value: 'pwd' } });
    expect(onSet).toHaveBeenLastCalledWith(['run'], 'pwd');
    store.getState().dispose();
  });
});
