import Alert from '@mui/material/Alert';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormHelperText from '@mui/material/FormHelperText';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
import { PolicyExpressionBuilder } from 'components/expression-builder/PolicyExpressionBuilder';
import CustomAutocompleteFormik from 'components/fields/CustomAutocompleteFormik';
import { ICustomAutocompleteOption } from 'components/fields/CustomAutocomplete';
import CustomTextFieldFormik from 'components/fields/CustomTextFieldFormik';
import { SECURITY_RULE_EXPRESSION_ERROR_MESSAGE } from 'constants/security';
import { useFormikContext } from 'formik';
import { ExpressionTreeExpression } from 'interfaces/expression.interface';
import yup from 'utils/YupSchema';

/**
 * Form values for creating or editing a security rule.
 */
export interface IAddRuleFormValues {
  /** Rule name */
  name: string;
  /** Rule description */
  description: string;
  /** Selected security category ID */
  security_category_id: number | undefined;
  /** Whether the rule is enabled for automatic security screening */
  is_active: boolean;
  /** Last complete expression, or null when the builder is empty */
  expression: ExpressionTreeExpression | null;
  /** Set while the builder holds an incomplete draft, which `expression` does not reflect; blocks saving */
  expression_error?: string;
}

/**
 * Default initial values for a new security rule form.
 */
export const AddRuleFormInitialValues: IAddRuleFormValues = {
  name: '',
  description: '',
  security_category_id: undefined,
  is_active: true,
  expression: null,
  expression_error: undefined
};

/**
 * Yup validation schema for the security rule form.
 */
export const AddRuleFormYupSchema = yup.object().shape({
  name: yup.string().required('Name is required').max(100, 'Name must be 100 characters or less'),
  description: yup.string().required('Description is required').max(500, 'Description must be 500 characters or less'),
  security_category_id: yup.number().required('Category is required'),
  is_active: yup.boolean(),
  expression: yup.mixed<ExpressionTreeExpression>().nullable(),
  expression_error: yup
    .string()
    .optional()
    .test('valid-expression-builder-draft', SECURITY_RULE_EXPRESSION_ERROR_MESSAGE, (value) => !value)
});

interface IAddRuleFormProps {
  /** Active security categories available for selection */
  categoryOptions: ICustomAutocompleteOption<number>[];
}

/**
 * Form component for creating or editing a security rule.
 *
 * Must be used within a Formik context (wrapped by EditDialog or similar).
 *
 * The expression is optional. The form says when a rule has none, and warns when saving would remove a stored one.
 *
 * @param {IAddRuleFormProps} props
 * @returns {React.ReactElement}
 */
export const AddRuleForm = (props: IAddRuleFormProps) => {
  const { categoryOptions } = props;
  const { values, initialValues, submitCount, setFieldValue } = useFormikContext<IAddRuleFormValues>();
  const showExpressionError = submitCount > 0 && Boolean(values.expression_error);
  const isExpressionEmpty = !values.expression && !values.expression_error;

  return (
    <Stack gap={2} sx={{ pt: 1, minWidth: { xs: 300, sm: 520 } }}>
      <CustomTextFieldFormik label="Name" name="name" required inputProps={{ maxLength: 100 }} />
      <CustomTextFieldFormik
        label="Description"
        name="description"
        required
        multiline
        minRows={3}
        slotProps={{ htmlInput: { maxLength: 500 } }}
      />
      <CustomAutocompleteFormik
        id="security_category_id"
        name="security_category_id"
        label="Category"
        required
        options={categoryOptions}
      />
      <FormControlLabel
        control={
          <Switch
            checked={values.is_active}
            onChange={(_, checked) => setFieldValue('is_active', checked)}
            color="primary"
          />
        }
        label={values.is_active ? 'Active' : 'Inactive'}
      />
      <Stack gap={1}>
        <Typography variant="subtitle2">Expression</Typography>
        <Typography variant="body2" color="textSecondary">
          Applies to new uploads. Features already uploaded are not checked again when you save.
        </Typography>
        <PolicyExpressionBuilder
          value={values.expression}
          onChange={(expression) => setFieldValue('expression', expression, false)}
          onValidationChange={(error) => setFieldValue('expression_error', error ?? undefined, false)}
        />
        {showExpressionError && <FormHelperText error>{SECURITY_RULE_EXPRESSION_ERROR_MESSAGE}</FormHelperText>}
        {isExpressionEmpty &&
          (initialValues.expression ? (
            <Alert severity="warning">
              Saving removes this rule's expression. It will no longer be applied automatically.
            </Alert>
          ) : (
            <Alert severity="info">
              A rule without an expression is not applied automatically. Reviewers can still assign it.
            </Alert>
          ))}
      </Stack>
    </Stack>
  );
};
