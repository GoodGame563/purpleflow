import type { Json, ValueSchema } from '@purpleflow/core';
import { useEffect, useState } from 'react';
import { Button, Input } from '../../components/ui';
import { Select } from '../../components/Dropdown';
import { newSchemaValue, schemaNumber, setSchemaProperty } from './schema-form';

function NumericField({ value, label, onChange }: { value: Json; label: string; onChange(value: Json): void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <Input
      aria-label={label}
      inputMode="decimal"
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(schemaNumber(event.target.value));
      }}
    />
  );
}

/** The supported schema subset is shared by every installed package. Text is rendered as text, never HTML. */
export function SchemaForm({
  schema,
  value,
  onChange,
  label = 'Значение',
}: {
  schema: ValueSchema;
  value: Json;
  onChange(value: Json): void;
  label?: string;
}) {
  if (schema.type === 'object') {
    const record = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return (
      <div className="adapter-schema" role="group" aria-label={label}>
        {schema.description && <p className="harness-meta">{schema.description}</p>}
        {Object.entries(schema.properties).map(([name, child]) => {
          const present = Object.hasOwn(record, name);
          const title = child.title || name;
          return (
            <div className="adapter-schema-field" key={name}>
              <label className="adapter-presence">
                <input
                  type="checkbox"
                  checked={present}
                  aria-label={`Задать ${label}.${name}`}
                  onChange={(event) => onChange(setSchemaProperty(value, name, event.target.checked ? newSchemaValue(child) : undefined))}
                />{' '}
                {title}
                {schema.required.includes(name) ? ' · обязательное' : ' · необязательное'}
              </label>
              {present ? (
                <SchemaForm
                  schema={child}
                  value={record[name]}
                  label={`${label}.${name}`}
                  onChange={(next) => onChange(setSchemaProperty(value, name, next))}
                />
              ) : (
                <small className="harness-meta">Не задано</small>
              )}
            </div>
          );
        })}
        {Object.keys(schema.properties).length === 0 && <span className="harness-meta">Настройки не требуются</span>}
      </div>
    );
  }
  if (schema.type === 'array') {
    const values = Array.isArray(value) ? value : [];
    return (
      <div className="adapter-schema" role="group" aria-label={label}>
        {schema.description && <p className="harness-meta">{schema.description}</p>}
        {values.map((item, index) => (
          <div key={index} className="adapter-schema-item">
            <SchemaForm
              schema={schema.items}
              value={item}
              label={`${label}[${index}]`}
              onChange={(next) => onChange(values.map((old, i) => (i === index ? next : old)))}
            />
            <Button onClick={() => onChange(values.filter((_, i) => i !== index))} aria-label={`Удалить ${label}[${index}]`}>
              Удалить
            </Button>
          </div>
        ))}
        <Button onClick={() => onChange([...values, newSchemaValue(schema.items)])}>Добавить элемент в {label}</Button>
      </div>
    );
  }
  if (schema.enum)
    return (
      <div className="field">
        <Select
          ariaLabel={label}
          value={String(schema.enum.findIndex((option) => option === value))}
          options={schema.enum.map((option, index) => ({ value: String(index), label: String(option) }))}
          onChange={(index) => onChange(schema.enum![Number(index)])}
        />
        {schema.description && <small className="harness-meta">{schema.description}</small>}
      </div>
    );
  if (schema.type === 'boolean')
    return (
      <Select
        ariaLabel={label}
        value={value === true ? 'true' : 'false'}
        options={[
          { value: 'false', label: 'Нет (false)' },
          { value: 'true', label: 'Да (true)' },
        ]}
        onChange={(next) => onChange(next === 'true')}
      />
    );
  return (
    <div className="field">
      {schema.type !== 'string' ? (
        <NumericField value={value} label={label} onChange={onChange} />
      ) : (
        <Input aria-label={label} value={String(value ?? '')} onChange={(event) => onChange(event.target.value)} />
      )}
      <small className="harness-meta">
        {schema.description || (schema.type === 'integer' ? 'Целое число' : schema.type === 'number' ? 'Число' : 'Строка, включая пустую')}
      </small>
    </div>
  );
}
