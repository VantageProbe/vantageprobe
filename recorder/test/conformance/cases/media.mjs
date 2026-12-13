// Dragging and files (playwright-playground.com)
export default [
  { id: 'drag-and-drop-native', area: 'drag and drop', network: true, url: (e) => `${e.pg}/keyboard/drag-and-drop`,
    record: async (r) => { await r.page.getByText('Drag me').dragTo(r.page.getByText('Drop here')); },
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'Element dropped!' }],
    expect: { actions: ['goto', 'dragTo'] } },
  { id: 'file-upload', area: 'file upload', network: true, url: (e) => `${e.pg}/forms/file-upload`,
    files: { 'files/invoice.md': 'hello' },
    // choosing a file is not something the picture of a page can do, so the step is written in the editor
    steps: (e) => [
      { action: 'goto', value: `${e.pg}/forms/file-upload` },
      { action: 'upload', name: 'Attach the invoice', targets: ['css=#file-upload'], value: 'files/invoice.md' },
    ],
    finish: (s) => [...s, { action: 'assertText', targets: ['css=main'], value: 'invoice.md' }] },
];
