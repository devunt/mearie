use super::super::CodegenContext;
use crate::error::{MearieError, Result};
use crate::graphql::ast::*;
use crate::schema::{DocumentIndex, SchemaIndex, TypeInfo};
use crate::source::SourceBuf;
use itertools::chain;
use oxc_allocator::Box as OxcBox;
use oxc_ast::AstBuilder;
use oxc_ast::ast::*;
use oxc_codegen::Codegen;
use oxc_span::{SPAN, SourceType};
use rustc_hash::FxHashSet;

type StmtVec<'b> = oxc_allocator::Vec<'b, Statement<'b>>;

pub struct RuntimeGenerator<'a, 'b> {
    ast: AstBuilder<'b>,
    schema: &'a SchemaIndex<'b>,
    document: &'a DocumentIndex<'b>,
}

impl<'a, 'b> RuntimeGenerator<'a, 'b> {
    pub fn new(ctx: &'b CodegenContext, schema: &'a SchemaIndex<'b>, document: &'a DocumentIndex<'b>) -> Self {
        Self {
            ast: ctx.ast(),
            schema,
            document,
        }
    }

    pub fn generate(&self) -> Result<SourceBuf> {
        let statements = self.ast.vec_from_iter(chain![
            self.gen_artifacts()?,
            std::iter::once(self.gen_schema()?),
            self.gen_graphql_runtime(),
        ]);

        Ok(self.source("graphql.js", statements))
    }

    /// The schema on its own, which changes only with the schema and not with the documents.
    pub fn generate_schema(&self) -> Result<SourceBuf> {
        let statements = self.ast.vec1(self.gen_schema()?);

        Ok(self.source("schema.js", statements))
    }

    fn source(&self, file_path: &str, statements: StmtVec<'b>) -> SourceBuf {
        let program = self.ast.program(
            SPAN,
            SourceType::default(),
            "",
            self.ast.vec(),
            None,
            self.ast.vec(),
            statements,
        );

        let code = Codegen::new().build(&program).code;

        SourceBuf {
            code,
            file_path: file_path.to_string(),
            importable_file_path: None,
            start_line: 1,
        }
    }

    fn gen_artifacts(&self) -> Result<StmtVec<'b>> {
        let operations: Result<Vec<_>> = self
            .document
            .operations()
            .filter_map(|operation| operation.name.map(|name| (name.as_str(), operation)))
            .map(|(name, operation)| self.create_operation_artifact(name, operation))
            .collect();

        let fragments: Result<Vec<_>> = self
            .document
            .fragments()
            .map(|fragment| self.create_fragment_artifact(fragment))
            .collect();

        let artifacts: Vec<_> = chain![operations?, fragments?].collect();
        let (statements, artifact_registrations): (Vec<_>, Vec<_>) = artifacts.into_iter().unzip();
        let artifact_map_stmt = self.stmt_artifact_map(&artifact_registrations);
        let artifact_by_name_stmt = self.stmt_artifact_by_name(&artifact_registrations);

        Ok(self
            .ast
            .vec_from_iter(chain![statements, [artifact_map_stmt, artifact_by_name_stmt]]))
    }

    fn create_operation_artifact(
        &self,
        name: &'b str,
        operation: &'b OperationDefinition<'b>,
    ) -> Result<(Statement<'b>, ArtifactRegistration<'b>)> {
        let source = self
            .document
            .get_operation_source(operation)
            .ok_or_else(|| MearieError::codegen("Operation source not found"))?;

        let stmt = self.stmt_operation_artifact(name, operation)?;
        let kind = operation.kind_str();

        Ok((stmt, ArtifactRegistration { kind, name, source }))
    }

    fn create_fragment_artifact(
        &self,
        fragment: &'b FragmentDefinition<'b>,
    ) -> Result<(Statement<'b>, ArtifactRegistration<'b>)> {
        let name = fragment.name.as_str();
        let source = self
            .document
            .get_fragment_source(fragment)
            .ok_or_else(|| MearieError::codegen("Fragment source not found"))?;

        let stmt = self.stmt_fragment_artifact(fragment)?;

        Ok((
            stmt,
            ArtifactRegistration {
                kind: "fragment",
                name,
                source,
            },
        ))
    }

    fn stmt_operation_artifact(&self, name: &str, operation: &'b OperationDefinition<'b>) -> Result<Statement<'b>> {
        let body = self.get_operation_body(operation)?;

        let (kind, root_type) = match operation.operation_type {
            OperationType::Query => ("query", "Query"),
            OperationType::Mutation => ("mutation", "Mutation"),
            OperationType::Subscription => ("subscription", "Subscription"),
        };

        let selections = self.flatten_selections(&operation.selection_set, root_type)?;
        let obj_expr = self.expr_artifact(name, &body, kind, &selections, Some(&operation.variable_definitions));

        let var_name = format!("${}", name);

        Ok(self.stmt_export_const(&var_name, obj_expr))
    }

    fn stmt_fragment_artifact(&self, fragment: &'b FragmentDefinition<'b>) -> Result<Statement<'b>> {
        let body = self.get_fragment_body(fragment)?;
        let name = fragment.name.as_str();

        let selections = self.flatten_selections(&fragment.selection_set, fragment.type_condition.as_str())?;
        let obj_expr = self.expr_artifact(name, &body, "fragment", &selections, None);

        let var_name = format!("${}", name);

        Ok(self.stmt_export_const(&var_name, obj_expr))
    }

    fn expr_artifact(
        &self,
        name: &str,
        body: &str,
        kind: &str,
        selections: &[SelectionNodeData<'b>],
        variables: Option<&bumpalo::collections::Vec<'b, VariableDefinition<'b>>>,
    ) -> Expression<'b> {
        let mut properties = self.ast.vec_from_array([
            self.prop_object("name", self.expr_string(name)),
            self.prop_object("body", self.expr_string(body)),
            self.prop_object("kind", self.expr_string(kind)),
            self.prop_object("selections", self.expr_selections_array(selections)),
        ]);

        if let Some(vars) = variables
            && !vars.is_empty()
        {
            properties.push(self.prop_object("variableDefs", self.expr_variable_defs_array(vars)));
        }

        Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
    }

    fn stmt_export_const(&self, name: &str, init: Expression<'b>) -> Statement<'b> {
        let id = self.ast.binding_pattern_binding_identifier(SPAN, self.ast.ident(name));

        let declarator = self.ast.variable_declarator(
            SPAN,
            VariableDeclarationKind::Const,
            id,
            None::<OxcBox<TSTypeAnnotation>>,
            Some(init),
            false,
        );
        let declarators = self.ast.vec1(declarator);

        let var_decl = self
            .ast
            .variable_declaration(SPAN, VariableDeclarationKind::Const, declarators, false);

        let export_decl = self.ast.export_named_declaration(
            SPAN,
            Some(Declaration::VariableDeclaration(self.ast.alloc(var_decl))),
            self.ast.vec(),
            None,
            ImportOrExportKind::Value,
            None::<OxcBox<WithClause>>,
        );

        Statement::ExportNamedDeclaration(self.ast.alloc(export_decl))
    }

    fn prop_object(&self, key: &str, value: Expression<'b>) -> ObjectPropertyKind<'b> {
        let property_key =
            PropertyKey::StaticIdentifier(self.ast.alloc(self.ast.identifier_name(SPAN, self.ast.ident(key))));

        let property = self
            .ast
            .object_property(SPAN, PropertyKind::Init, property_key, value, false, false, false);

        ObjectPropertyKind::ObjectProperty(self.ast.alloc(property))
    }

    fn stmt_artifact_map(&self, artifacts: &[ArtifactRegistration<'b>]) -> Statement<'b> {
        let properties = self.ast.vec_from_iter(artifacts.iter().map(|artifact| {
            let var_name = format!("${}", artifact.name);
            let var_ref = Expression::Identifier(
                self.ast
                    .alloc(self.ast.identifier_reference(SPAN, self.ast.ident(&var_name))),
            );

            let string_literal = self
                .ast
                .string_literal(SPAN, self.ast.str(artifact.source), None::<Str>);
            let property_key = PropertyKey::StringLiteral(self.ast.alloc(string_literal));

            let property =
                self.ast
                    .object_property(SPAN, PropertyKind::Init, property_key, var_ref, false, false, false);

            ObjectPropertyKind::ObjectProperty(self.ast.alloc(property))
        }));

        let obj_expr = Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)));

        self.stmt_export_const("artifactMap", obj_expr)
    }

    fn stmt_artifact_by_name(&self, artifacts: &[ArtifactRegistration<'b>]) -> Statement<'b> {
        let properties = self.ast.vec_from_iter(artifacts.iter().map(|artifact| {
            let var_name = format!("${}", artifact.name);
            let var_ref = Expression::Identifier(
                self.ast
                    .alloc(self.ast.identifier_reference(SPAN, self.ast.ident(&var_name))),
            );

            let key = format!("{}:{}", artifact.kind, artifact.name);
            let string_literal = self.ast.string_literal(SPAN, self.ast.str(&key), None::<Str>);
            let property_key = PropertyKey::StringLiteral(self.ast.alloc(string_literal));

            let property =
                self.ast
                    .object_property(SPAN, PropertyKind::Init, property_key, var_ref, false, false, false);

            ObjectPropertyKind::ObjectProperty(self.ast.alloc(property))
        }));

        let obj_expr = Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)));

        self.stmt_export_const("artifactByName", obj_expr)
    }

    fn gen_graphql_runtime(&self) -> StmtVec<'b> {
        self.ast.vec_from_iter(chain![
            std::iter::once(self.stmt_graphql_function()),
            ["query", "mutation", "subscription", "fragment"]
                .into_iter()
                .map(|kind| self.stmt_graphql_method(kind)),
            std::iter::once(self.stmt_graphql_enum_method()),
        ])
    }

    fn stmt_graphql_function(&self) -> Statement<'b> {
        let param_pattern = self.ast.binding_pattern_binding_identifier(SPAN, "artifact");
        let param = self.ast.formal_parameter(
            SPAN,
            self.ast.vec(),
            param_pattern,
            None::<OxcBox<TSTypeAnnotation>>,
            None::<OxcBox<Expression>>,
            false,
            None,
            false,
            false,
        );
        let formal_params = self.ast.formal_parameters(
            SPAN,
            FormalParameterKind::ArrowFormalParameters,
            self.ast.vec1(param),
            None::<OxcBox<FormalParameterRest>>,
        );

        let artifact_map_expr =
            Expression::Identifier(self.ast.alloc(self.ast.identifier_reference(SPAN, "artifactMap")));
        let artifact_expr = Expression::Identifier(self.ast.alloc(self.ast.identifier_reference(SPAN, "artifact")));
        let member_expr = self
            .ast
            .member_expression_computed(SPAN, artifact_map_expr, artifact_expr, false);

        let expression_body = member_expr.into();
        let function_body = self.ast.function_body(
            SPAN,
            self.ast.vec(),
            self.ast.vec1(Statement::ExpressionStatement(
                self.ast.alloc(self.ast.expression_statement(SPAN, expression_body)),
            )),
        );

        let arrow_function = self.ast.arrow_function_expression(
            SPAN,
            true,
            false,
            None::<OxcBox<TSTypeParameterDeclaration>>,
            self.ast.alloc(formal_params),
            None::<OxcBox<TSTypeAnnotation>>,
            self.ast.alloc(function_body),
        );

        let var_declarator = self.ast.variable_declarator(
            SPAN,
            VariableDeclarationKind::Const,
            self.ast.binding_pattern_binding_identifier(SPAN, "graphql"),
            None::<OxcBox<TSTypeAnnotation>>,
            Some(Expression::ArrowFunctionExpression(self.ast.alloc(arrow_function))),
            false,
        );

        let var_decl = self.ast.variable_declaration(
            SPAN,
            VariableDeclarationKind::Const,
            self.ast.vec1(var_declarator),
            false,
        );

        let export_decl = self.ast.export_named_declaration(
            SPAN,
            Some(Declaration::VariableDeclaration(self.ast.alloc(var_decl))),
            self.ast.vec(),
            None,
            ImportOrExportKind::Value,
            None::<OxcBox<WithClause>>,
        );

        Statement::ExportNamedDeclaration(self.ast.alloc(export_decl))
    }

    fn stmt_graphql_method(&self, kind: &'static str) -> Statement<'b> {
        let param_pattern = self.ast.binding_pattern_binding_identifier(SPAN, "name");
        let param = self.ast.formal_parameter(
            SPAN,
            self.ast.vec(),
            param_pattern,
            None::<OxcBox<TSTypeAnnotation>>,
            None::<OxcBox<Expression>>,
            false,
            None,
            false,
            false,
        );
        let formal_params = self.ast.formal_parameters(
            SPAN,
            FormalParameterKind::ArrowFormalParameters,
            self.ast.vec1(param),
            None::<OxcBox<FormalParameterRest>>,
        );

        let artifact_by_name_expr =
            Expression::Identifier(self.ast.alloc(self.ast.identifier_reference(SPAN, "artifactByName")));
        let prefix_expr = self.expr_string(&format!("{}:", kind));
        let name_expr = Expression::Identifier(self.ast.alloc(self.ast.identifier_reference(SPAN, "name")));
        let key_expr = Expression::BinaryExpression(self.ast.alloc(self.ast.binary_expression(
            SPAN,
            prefix_expr,
            BinaryOperator::Addition,
            name_expr,
        )));
        let lookup_expr = self
            .ast
            .member_expression_computed(SPAN, artifact_by_name_expr, key_expr, false);

        let expression_body = lookup_expr.into();
        let function_body = self.ast.function_body(
            SPAN,
            self.ast.vec(),
            self.ast.vec1(Statement::ExpressionStatement(
                self.ast.alloc(self.ast.expression_statement(SPAN, expression_body)),
            )),
        );

        let arrow_function = self.ast.arrow_function_expression(
            SPAN,
            true,
            false,
            None::<OxcBox<TSTypeParameterDeclaration>>,
            self.ast.alloc(formal_params),
            None::<OxcBox<TSTypeAnnotation>>,
            self.ast.alloc(function_body),
        );

        let graphql_expr = Expression::Identifier(self.ast.alloc(self.ast.identifier_reference(SPAN, "graphql")));
        let left = AssignmentTarget::StaticMemberExpression(self.ast.alloc_static_member_expression(
            SPAN,
            graphql_expr,
            self.ast.identifier_name(SPAN, self.ast.ident(kind)),
            false,
        ));
        let assignment = self.ast.assignment_expression(
            SPAN,
            AssignmentOperator::Assign,
            left,
            Expression::ArrowFunctionExpression(self.ast.alloc(arrow_function)),
        );

        Statement::ExpressionStatement(
            self.ast.alloc(
                self.ast
                    .expression_statement(SPAN, Expression::AssignmentExpression(self.ast.alloc(assignment))),
            ),
        )
    }

    fn stmt_graphql_enum_method(&self) -> Statement<'b> {
        let param_pattern = self.ast.binding_pattern_binding_identifier(SPAN, "value");
        let param = self.ast.formal_parameter(
            SPAN,
            self.ast.vec(),
            param_pattern,
            None::<OxcBox<TSTypeAnnotation>>,
            None::<OxcBox<Expression>>,
            false,
            None,
            false,
            false,
        );
        let formal_params = self.ast.formal_parameters(
            SPAN,
            FormalParameterKind::ArrowFormalParameters,
            self.ast.vec1(param),
            None::<OxcBox<FormalParameterRest>>,
        );

        let value_expr = Expression::Identifier(self.ast.alloc(self.ast.identifier_reference(SPAN, "value")));
        let function_body = self.ast.function_body(
            SPAN,
            self.ast.vec(),
            self.ast.vec1(Statement::ExpressionStatement(
                self.ast.alloc(self.ast.expression_statement(SPAN, value_expr)),
            )),
        );

        let arrow_function = self.ast.arrow_function_expression(
            SPAN,
            true,
            false,
            None::<OxcBox<TSTypeParameterDeclaration>>,
            self.ast.alloc(formal_params),
            None::<OxcBox<TSTypeAnnotation>>,
            self.ast.alloc(function_body),
        );

        let graphql_expr = Expression::Identifier(self.ast.alloc(self.ast.identifier_reference(SPAN, "graphql")));
        let left = AssignmentTarget::StaticMemberExpression(self.ast.alloc_static_member_expression(
            SPAN,
            graphql_expr,
            self.ast.identifier_name(SPAN, self.ast.ident("enum")),
            false,
        ));
        let assignment = self.ast.assignment_expression(
            SPAN,
            AssignmentOperator::Assign,
            left,
            Expression::ArrowFunctionExpression(self.ast.alloc(arrow_function)),
        );

        Statement::ExpressionStatement(
            self.ast.alloc(
                self.ast
                    .expression_statement(SPAN, Expression::AssignmentExpression(self.ast.alloc(assignment))),
            ),
        )
    }

    fn gen_schema(&self) -> Result<Statement<'b>> {
        let mut entity_properties = self.ast.vec();

        for (type_name, type_info) in self.schema.types() {
            if !matches!(type_info, TypeInfo::Object(_)) {
                continue;
            }

            if Some(type_name) == self.schema.query_type()
                || Some(type_name) == self.schema.mutation_type()
                || Some(type_name) == self.schema.subscription_type()
            {
                continue;
            }

            if let Some(key_field) = self.determine_key_field(type_name) {
                let key_fields_array_elements =
                    self.ast.vec1(ArrayExpressionElement::from(self.expr_string(key_field)));
                let key_fields_array = Expression::ArrayExpression(
                    self.ast
                        .alloc(self.ast.array_expression(SPAN, key_fields_array_elements)),
                );

                let entity_meta_props = self.ast.vec1(self.prop_object("keyFields", key_fields_array));
                let entity_meta_obj =
                    Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, entity_meta_props)));

                let type_name_literal = self.ast.string_literal(SPAN, self.ast.str(type_name), None::<Str>);
                let property_key = PropertyKey::StringLiteral(self.ast.alloc(type_name_literal));

                let property = self.ast.object_property(
                    SPAN,
                    PropertyKind::Init,
                    property_key,
                    entity_meta_obj,
                    false,
                    false,
                    false,
                );

                entity_properties.push(ObjectPropertyKind::ObjectProperty(self.ast.alloc(property)));
            }
        }

        let mut input_type_properties = self.ast.vec();

        for (type_name, type_info) in self.schema.types() {
            if let TypeInfo::InputObject(input_obj) = type_info {
                let fields_array_elements = self.ast.vec_from_iter(
                    input_obj
                        .fields
                        .iter()
                        .map(|field| ArrayExpressionElement::from(self.expr_from_input_field(field))),
                );
                let fields_array =
                    Expression::ArrayExpression(self.ast.alloc(self.ast.array_expression(SPAN, fields_array_elements)));

                let input_meta_props = self.ast.vec1(self.prop_object("fields", fields_array));
                let input_meta_obj =
                    Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, input_meta_props)));

                let type_name_literal = self.ast.string_literal(SPAN, self.ast.str(type_name), None::<Str>);
                let property_key = PropertyKey::StringLiteral(self.ast.alloc(type_name_literal));

                let property = self.ast.object_property(
                    SPAN,
                    PropertyKind::Init,
                    property_key,
                    input_meta_obj,
                    false,
                    false,
                    false,
                );

                input_type_properties.push(ObjectPropertyKind::ObjectProperty(self.ast.alloc(property)));
            }
        }

        let mut union_properties = self.ast.vec();

        for (type_name, type_info) in self.schema.types() {
            if let TypeInfo::Union(union_def) = type_info {
                let members_array_elements = self.ast.vec_from_iter(
                    union_def
                        .members
                        .iter()
                        .map(|member| ArrayExpressionElement::from(self.expr_string(member.as_str()))),
                );
                let members_array = Expression::ArrayExpression(
                    self.ast.alloc(self.ast.array_expression(SPAN, members_array_elements)),
                );

                let union_meta_props = self.ast.vec1(self.prop_object("members", members_array));
                let union_meta_obj =
                    Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, union_meta_props)));

                let type_name_literal = self.ast.string_literal(SPAN, self.ast.str(type_name), None::<Str>);
                let property_key = PropertyKey::StringLiteral(self.ast.alloc(type_name_literal));

                let property = self.ast.object_property(
                    SPAN,
                    PropertyKind::Init,
                    property_key,
                    union_meta_obj,
                    false,
                    false,
                    false,
                );

                union_properties.push(ObjectPropertyKind::ObjectProperty(self.ast.alloc(property)));
            }
        }

        let entities_obj =
            Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, entity_properties)));
        let input_types_obj =
            Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, input_type_properties)));
        let mut schema_props = self.ast.vec_from_array([
            self.prop_object("entities", entities_obj),
            self.prop_object("inputs", input_types_obj),
        ]);

        if !union_properties.is_empty() {
            let unions_obj =
                Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, union_properties)));
            schema_props.push(self.prop_object("unions", unions_obj));
        }

        let schema_obj = Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, schema_props)));

        Ok(self.stmt_export_const("schema", schema_obj))
    }

    fn expr_string(&self, value: &str) -> Expression<'b> {
        Expression::StringLiteral(
            self.ast
                .alloc(self.ast.string_literal(SPAN, self.ast.str(value), None::<Str>)),
        )
    }

    fn expr_number(&self, value: f64) -> Expression<'b> {
        Expression::NumericLiteral(self.ast.alloc(self.ast.numeric_literal(
            SPAN,
            value,
            None::<Str>,
            NumberBase::Decimal,
        )))
    }

    fn expr_boolean(&self, value: bool) -> Expression<'b> {
        Expression::BooleanLiteral(self.ast.alloc(self.ast.boolean_literal(SPAN, value)))
    }

    fn expr_null(&self) -> Expression<'b> {
        Expression::NullLiteral(self.ast.alloc(self.ast.null_literal(SPAN)))
    }

    fn expr_selections_array(&self, selections: &[SelectionNodeData<'b>]) -> Expression<'b> {
        let elements = self.ast.vec_from_iter(
            selections
                .iter()
                .map(|selection| ArrayExpressionElement::from(self.expr_from_selection_node(selection))),
        );

        Expression::ArrayExpression(self.ast.alloc(self.ast.array_expression(SPAN, elements)))
    }

    fn expr_variable_defs_array(
        &self,
        variables: &bumpalo::collections::Vec<'b, VariableDefinition<'b>>,
    ) -> Expression<'b> {
        let elements = self.ast.vec_from_iter(
            variables
                .iter()
                .map(|var_def| ArrayExpressionElement::from(self.expr_from_variable_def(var_def))),
        );

        Expression::ArrayExpression(self.ast.alloc(self.ast.array_expression(SPAN, elements)))
    }

    fn expr_from_variable_def(&self, var_def: &VariableDefinition<'b>) -> Expression<'b> {
        let var_name = var_def.variable.as_str();
        let type_name = var_def.typ.innermost_type().as_str();
        let is_nullable = var_def.typ.is_nullable();
        let is_array = var_def.typ.is_list();

        let mut properties = self.ast.vec_from_array([
            self.prop_object("name", self.expr_string(var_name)),
            self.prop_object("type", self.expr_string(type_name)),
        ]);

        if is_array {
            properties.push(self.prop_object("array", self.expr_boolean(true)));
        }

        if is_nullable {
            properties.push(self.prop_object("nullable", self.expr_boolean(true)));
        }

        Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
    }

    fn expr_from_input_field(&self, field: &crate::graphql::ast::InputValueDefinition) -> Expression<'b> {
        let field_name = field.name.as_str();
        let type_name = field.typ.innermost_type().as_str();
        let is_nullable = field.typ.is_nullable();
        let is_array = field.typ.is_list();

        let mut properties = self.ast.vec_from_array([
            self.prop_object("name", self.expr_string(field_name)),
            self.prop_object("type", self.expr_string(type_name)),
        ]);

        if is_array {
            properties.push(self.prop_object("array", self.expr_boolean(true)));
        }

        if is_nullable {
            properties.push(self.prop_object("nullable", self.expr_boolean(true)));
        }

        Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
    }

    fn expr_from_selection_node(&self, node: &SelectionNodeData<'b>) -> Expression<'b> {
        match node {
            SelectionNodeData::Field {
                name,
                type_name,
                array,
                nullable,
                alias,
                args,
                selections,
                directives,
            } => {
                let mut properties = self.ast.vec();

                properties.push(self.prop_object("kind", self.expr_string("Field")));
                properties.push(self.prop_object("name", self.expr_string(name)));

                if let Some(type_name) = type_name {
                    properties.push(self.prop_object("type", self.expr_string(type_name)));
                }

                if array.unwrap_or(false) {
                    properties.push(self.prop_object("array", self.expr_boolean(true)));
                }

                if nullable.unwrap_or(false) {
                    properties.push(self.prop_object("nullable", self.expr_boolean(true)));
                }

                if let Some(alias) = alias {
                    properties.push(self.prop_object("alias", self.expr_string(alias)));
                }

                if let Some(args) = args {
                    let args_props = self.ast.vec_from_iter(
                        args.iter()
                            .map(|arg| self.prop_object(arg.name.as_str(), self.expr_arg_value(&arg.value))),
                    );
                    let args_expr =
                        Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, args_props)));
                    properties.push(self.prop_object("args", args_expr));
                }

                if let Some(selections) = selections {
                    properties.push(self.prop_object("selections", self.expr_selections_array(selections)));
                }

                if let Some(directives) = directives
                    && !directives.is_empty()
                {
                    properties.push(self.prop_object("directives", self.expr_directives_array(directives)));
                }

                Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
            }
            SelectionNodeData::FragmentSpread {
                name,
                args,
                directives,
                selections,
            } => {
                let mut properties = self.ast.vec();

                properties.push(self.prop_object("kind", self.expr_string("FragmentSpread")));
                properties.push(self.prop_object("name", self.expr_string(name)));

                if let Some(args) = args
                    && !args.is_empty()
                {
                    let args_props = self.ast.vec_from_iter(
                        args.iter()
                            .map(|arg| self.prop_object(arg.name.as_str(), self.expr_arg_value(&arg.value))),
                    );
                    let args_expr =
                        Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, args_props)));
                    properties.push(self.prop_object("args", args_expr));
                }

                if let Some(directives) = directives
                    && !directives.is_empty()
                {
                    properties.push(self.prop_object("directives", self.expr_directives_array(directives)));
                }

                properties.push(self.prop_object("selections", self.expr_selections_array(selections)));

                Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
            }
            SelectionNodeData::InlineFragment {
                on,
                directives,
                selections,
            } => {
                let mut properties = self
                    .ast
                    .vec_from_array([self.prop_object("kind", self.expr_string("InlineFragment"))]);

                if let Some(on) = on {
                    properties.push(self.prop_object("on", self.expr_string(on)));
                }

                if let Some(directives) = directives
                    && !directives.is_empty()
                {
                    properties.push(self.prop_object("directives", self.expr_directives_array(directives)));
                }

                properties.push(self.prop_object("selections", self.expr_selections_array(selections)));

                Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
            }
        }
    }

    fn expr_variable_object(&self, name: &str) -> Expression<'b> {
        let properties = self.ast.vec_from_array([
            self.prop_object("kind", self.expr_string("variable")),
            self.prop_object("name", self.expr_string(name)),
        ]);
        Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
    }

    fn expr_directives_array(&self, directives: &[crate::graphql::ast::Directive<'b>]) -> Expression<'b> {
        let elements = self.ast.vec_from_iter(
            directives
                .iter()
                .map(|directive| ArrayExpressionElement::from(self.expr_directive(directive))),
        );
        Expression::ArrayExpression(self.ast.alloc(self.ast.array_expression(SPAN, elements)))
    }

    fn expr_directive(&self, directive: &crate::graphql::ast::Directive<'b>) -> Expression<'b> {
        let mut properties = self.ast.vec();
        properties.push(self.prop_object("name", self.expr_string(directive.name.as_str())));

        if !directive.arguments.is_empty() {
            let args_props = self.ast.vec_from_iter(
                directive
                    .arguments
                    .iter()
                    .map(|arg| self.prop_object(arg.name.as_str(), self.expr_from_graphql_value(&arg.value))),
            );
            let args_expr = Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, args_props)));
            properties.push(self.prop_object("args", args_expr));
        }

        Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
    }

    fn expr_arg_value(&self, value: &Value<'b>) -> Expression<'b> {
        match value {
            Value::Variable(name) => self.expr_variable_object(name.as_str()),
            _ => {
                let properties = self.ast.vec_from_array([
                    self.prop_object("kind", self.expr_string("literal")),
                    self.prop_object("value", self.expr_from_graphql_value(value)),
                ]);
                Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
            }
        }
    }

    fn expr_from_graphql_value(&self, value: &Value<'b>) -> Expression<'b> {
        match value {
            Value::Variable(name) => self.expr_variable_object(name.as_str()),
            Value::Int(s) => {
                let num = s.parse::<i64>().unwrap_or(0) as f64;
                self.expr_number(num)
            }
            Value::Float(s) => {
                let num = s.parse::<f64>().unwrap_or(0.0);
                self.expr_number(num)
            }
            Value::String(s) => self.expr_string(s),
            Value::Boolean(b) => self.expr_boolean(*b),
            Value::Null => self.expr_null(),
            Value::Enum(name) => self.expr_string(name.as_str()),
            Value::List(items) => {
                let elements = self.ast.vec_from_iter(
                    items
                        .iter()
                        .map(|item| ArrayExpressionElement::from(self.expr_from_graphql_value(item))),
                );
                Expression::ArrayExpression(self.ast.alloc(self.ast.array_expression(SPAN, elements)))
            }
            Value::Object(fields) => {
                let properties =
                    self.ast.vec_from_iter(fields.iter().map(|field| {
                        self.prop_object(field.name.as_str(), self.expr_from_graphql_value(&field.value))
                    }));
                Expression::ObjectExpression(self.ast.alloc(self.ast.object_expression(SPAN, properties)))
            }
        }
    }

    fn flatten_selections(
        &self,
        selection_set: &'b SelectionSet<'b>,
        parent_type: &str,
    ) -> Result<Vec<SelectionNodeData<'b>>> {
        let mut result = Vec::new();

        // Inject __typename and key fields for non-root composite types,
        // matching the transformation phase that injects them into the body.
        if !self.is_root_type(parent_type) && self.schema.has_type(parent_type) {
            let has_typename = selection_set
                .selections
                .iter()
                .any(|s| matches!(s, Selection::Field(f) if f.name.as_str() == "__typename"));

            if !has_typename {
                result.push(SelectionNodeData::Field {
                    name: "__typename",
                    type_name: None,
                    array: None,
                    nullable: None,
                    alias: None,
                    args: None,
                    selections: None,
                    directives: None,
                });
            }
        }

        if !self.is_root_type(parent_type)
            && self.schema.is_object(parent_type)
            && let Some(key_field) = self.determine_key_field(parent_type)
        {
            let has_key_field = selection_set
                .selections
                .iter()
                .any(|s| matches!(s, Selection::Field(f) if f.name.as_str() == key_field));

            if !has_key_field {
                let field_def = self.schema.get_field(parent_type, key_field).ok_or_else(|| {
                    MearieError::codegen(format!("Key field '{}' not found on type '{}'", key_field, parent_type))
                })?;

                let type_name = field_def.typ.innermost_type().to_string();
                let is_array = field_def.typ.is_list();
                let is_nullable = field_def.typ.is_nullable();

                result.push(SelectionNodeData::Field {
                    name: key_field,
                    type_name: Some(type_name),
                    array: Some(is_array),
                    nullable: Some(is_nullable),
                    alias: None,
                    args: None,
                    selections: None,
                    directives: None,
                });
            }
        }

        for selection in &selection_set.selections {
            match selection {
                Selection::Field(field) => {
                    let node = self.process_field(field, parent_type)?;
                    result.push(node);
                }
                Selection::FragmentSpread(spread) => {
                    let node = self.process_fragment_spread(spread, parent_type)?;
                    result.push(node);
                }
                Selection::InlineFragment(inline) => {
                    let node = self.process_inline_fragment(inline, parent_type)?;
                    result.push(node);
                }
            }
        }

        Ok(result)
    }

    fn is_root_type(&self, type_name: &str) -> bool {
        type_name == "Query"
            || type_name == "Mutation"
            || type_name == "Subscription"
            || Some(type_name) == self.schema.query_type()
            || Some(type_name) == self.schema.mutation_type()
            || Some(type_name) == self.schema.subscription_type()
    }

    fn process_field(&self, field: &'b Field<'b>, parent_type: &str) -> Result<SelectionNodeData<'b>> {
        let name = field.name.as_str();
        let alias = field.alias.map(|a| a.as_str());

        if name.starts_with("__") {
            return Ok(SelectionNodeData::Field {
                name,
                type_name: None,
                array: None,
                nullable: None,
                alias,
                args: None,
                selections: None,
                directives: None,
            });
        }

        let field_def = self
            .schema
            .get_field(parent_type, name)
            .ok_or_else(|| MearieError::codegen(format!("Field '{}' not found on type '{}'", name, parent_type)))?;

        let type_name = field_def.typ.innermost_type().to_string();
        let is_array = field_def.typ.is_list();
        let is_nullable = field_def.typ.is_nullable();

        let args = if field.arguments.is_empty() {
            None
        } else {
            Some(&field.arguments[..])
        };

        let selections = if field.selection_set.is_empty() {
            None
        } else {
            let nested = self.flatten_selections(&field.selection_set, &type_name)?;
            Some(nested)
        };

        let directives = if field.directives.is_empty() {
            None
        } else {
            Some(&field.directives[..])
        };

        Ok(SelectionNodeData::Field {
            name,
            type_name: Some(type_name),
            array: Some(is_array),
            nullable: Some(is_nullable),
            alias,
            args,
            selections,
            directives,
        })
    }

    fn process_fragment_spread(
        &self,
        spread: &'b FragmentSpread<'b>,
        parent_type: &str,
    ) -> Result<SelectionNodeData<'b>> {
        let fragment = self
            .document
            .get_fragment(spread.fragment_name.as_str())
            .ok_or_else(|| MearieError::codegen(format!("Fragment '{}' not found", spread.fragment_name.as_str())))?;

        let type_condition = fragment.type_condition.as_str();
        let selections = self.flatten_selections(&fragment.selection_set, type_condition)?;

        let args = if !spread.arguments.is_empty() || !fragment.variable_definitions.is_empty() {
            Some(spread.arguments.as_slice())
        } else {
            None
        };

        let node = SelectionNodeData::FragmentSpread {
            name: spread.fragment_name.as_str(),
            args,
            directives: if spread.directives.is_empty() {
                None
            } else {
                Some(&spread.directives[..])
            },
            selections,
        };

        // The runtime checks the type of the data only for inline fragments, and only for object types. A spread on an
        // abstract type stays as it is, which the runtime reads for every type.
        if self.schema.is_abstract(parent_type) && self.schema.is_object(type_condition) {
            return Ok(SelectionNodeData::InlineFragment {
                on: Some(type_condition.to_string()),
                directives: None,
                selections: vec![node],
            });
        }

        Ok(node)
    }

    fn process_inline_fragment(
        &self,
        inline: &'b InlineFragment<'b>,
        parent_type: &str,
    ) -> Result<SelectionNodeData<'b>> {
        let type_condition = inline.type_condition.map(|t| t.as_str());
        let selection_parent_type = type_condition.unwrap_or(parent_type);

        let selections = self.flatten_selections(&inline.selection_set, selection_parent_type)?;

        Ok(SelectionNodeData::InlineFragment {
            on: type_condition.map(str::to_string),
            directives: if inline.directives.is_empty() {
                None
            } else {
                Some(&inline.directives[..])
            },
            selections,
        })
    }

    fn get_operation_body(&self, operation: &OperationDefinition<'b>) -> Result<String> {
        let source = self
            .document
            .get_transformed_operation_source(operation)
            .ok_or_else(|| MearieError::codegen("Operation source not found"))?
            .trim();

        self.get_body_with_fragments(source, &operation.selection_set)
    }

    fn get_fragment_body(&self, fragment: &FragmentDefinition<'b>) -> Result<String> {
        let source = self
            .document
            .get_transformed_fragment_source(fragment)
            .ok_or_else(|| MearieError::codegen("Fragment source not found"))?
            .trim();

        self.get_body_with_fragments(source, &fragment.selection_set)
    }

    fn get_body_with_fragments(&self, source: &str, selection_set: &SelectionSet<'b>) -> Result<String> {
        let fragment_names = self.collect_fragment_names(selection_set);

        let mut fragment_sources = vec![source];

        for fragment_name in &fragment_names {
            if let Some(fragment) = self.document.get_fragment(fragment_name) {
                let fragment_source = self
                    .document
                    .get_transformed_fragment_source(fragment)
                    .ok_or_else(|| MearieError::codegen("Fragment source not found"))?
                    .trim();

                fragment_sources.push(fragment_source);
            }
        }

        Ok(fragment_sources.join("\n\n"))
    }

    fn collect_fragment_names(&self, selection_set: &SelectionSet<'b>) -> FxHashSet<&'b str> {
        let mut names = FxHashSet::default();

        for selection in &selection_set.selections {
            match selection {
                Selection::Field(field) => {
                    if !field.selection_set.is_empty() {
                        names.extend(self.collect_fragment_names(&field.selection_set));
                    }
                }
                Selection::FragmentSpread(spread) => {
                    let fragment_name = spread.fragment_name.as_str();
                    if names.insert(fragment_name)
                        && let Some(fragment) = self.document.get_fragment(fragment_name)
                    {
                        names.extend(self.collect_fragment_names(&fragment.selection_set));
                    }
                }
                Selection::InlineFragment(inline) => {
                    names.extend(self.collect_fragment_names(&inline.selection_set));
                }
            }
        }

        names
    }

    fn determine_key_field(&self, type_name: &str) -> Option<&'static str> {
        const KEY_FIELD_NAMES: [&str; 3] = ["id", "_id", "uuid"];

        let fields = self.schema.get_object_fields(type_name)?;

        for &key_name in &KEY_FIELD_NAMES {
            if let Some(&field_def) = fields.get(key_name) {
                let is_nullable = field_def.typ.is_nullable();
                let is_list = field_def.typ.is_list();
                let innermost_type = field_def.typ.innermost_type().as_str();
                let is_scalar = self.schema.is_scalar(innermost_type);

                if !is_nullable && !is_list && is_scalar {
                    return Some(key_name);
                }
            }
        }

        None
    }
}

enum SelectionNodeData<'b> {
    Field {
        name: &'b str,
        type_name: Option<String>,
        array: Option<bool>,
        nullable: Option<bool>,
        alias: Option<&'b str>,
        args: Option<&'b [crate::graphql::ast::Argument<'b>]>,
        selections: Option<Vec<SelectionNodeData<'b>>>,
        directives: Option<&'b [crate::graphql::ast::Directive<'b>]>,
    },
    FragmentSpread {
        name: &'b str,
        args: Option<&'b [crate::graphql::ast::Argument<'b>]>,
        directives: Option<&'b [crate::graphql::ast::Directive<'b>]>,
        selections: Vec<SelectionNodeData<'b>>,
    },
    InlineFragment {
        on: Option<String>,
        directives: Option<&'b [crate::graphql::ast::Directive<'b>]>,
        selections: Vec<SelectionNodeData<'b>>,
    },
}

struct ArtifactRegistration<'b> {
    kind: &'static str,
    name: &'b str,
    source: &'b str,
}
