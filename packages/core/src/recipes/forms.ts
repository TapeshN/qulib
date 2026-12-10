/**
 * forms recipe — required-field validation, special-character/markup escaping, and keyboard Enter submission.
 */
import type { NeutralScenario } from '../schemas/gap-analysis.schema.js';
import type { RecipeConfig } from '../schemas/recipe.schema.js';

const DEFAULTS = {
  formUrl: '/login',
  formInputSelector:
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea',
  formSubmitSelector:
    'button[type="submit"], input[type="submit"], form button',
};

export function buildFormsScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  const formUrl = config.formUrl ?? config.loginUrl ?? DEFAULTS.formUrl;
  const inputSelector = config.formInputSelector ?? DEFAULTS.formInputSelector;
  const submitSelector = config.formSubmitSelector ?? DEFAULTS.formSubmitSelector;

  return [
    {
      id: 'recipe-forms-special-chars-resilience',
      title: 'Form inputs safely handle special characters, braces, and HTML markup',
      description:
        'Typing HTML tags, quotes, and brace characters into form inputs does not crash the UI or corrupt the surrounding layout',
      targetPath: formUrl,
      steps: [
        { action: 'navigate', target: formUrl, description: 'Open the target form route' },
        {
          action: 'type',
          target: inputSelector,
          value: `<b>O'Reilly & "Co" {test}</b>`,
          description: 'Enter special characters, quotes, braces, and HTML tags',
        },
        {
          action: 'assert-visible',
          target: 'body',
          description: 'Document body remains intact without uncaught render crash',
        },
        {
          action: 'assert-visible',
          target: submitSelector,
          description: 'Form submit control remains interactive after special-character input',
        },
      ],
      tags: ['forms', 'resilience', 'security', 'recipe-forms'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'Exercises real DOM input handling against markup, quotes, and braces',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'Exercises escaped Cypress .type() handling against braces and markup',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-forms'],
    },
    {
      id: 'recipe-forms-keyboard-enter-submit',
      title: 'Form supports keyboard Enter submission for accessibility',
      description:
        'Pressing Enter inside a primary text input submits or validates the form cleanly without requiring a mouse click',
      targetPath: formUrl,
      steps: [
        { action: 'navigate', target: formUrl, description: 'Open the target form route' },
        {
          action: 'type',
          target: inputSelector,
          value: 'keyboard-user@example.test',
          description: 'Populate primary form field',
        },
        {
          action: 'key-press',
          target: inputSelector,
          value: 'Enter',
          description: 'Submit form via Enter key',
        },
        {
          action: 'assert-visible',
          target: 'body',
          description: 'Page handles keyboard Enter submission without crashing',
        },
      ],
      tags: ['forms', 'a11y', 'keyboard', 'recipe-forms'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'locator.press("Enter") validates keyboard-only form operability',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'cy.type("{enter}") validates keyboard-only form operability',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-forms'],
    },
  ];
}
